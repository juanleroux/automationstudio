const express = require('express');
const router = express.Router();
const net = require('net');
const fs = require('fs');
const path = require('path');
const { MmsServer } = require('../lib/mmsSim');
const { MmsClient } = require('../lib/mmsClient');

// ─── IEC 61850 sim persistence ────────────────────────────────────────────────
// Persists last-started IEC 61850 sim config so it auto-restores on container
// restart, keeping port 102 open for Ignition even before the UI is opened.
const simStateDir = path.join(__dirname, '../config');
const iec61850StatePath = path.join(simStateDir, 'iec61850_sim.json');

function saveIec61850State(port, objects) {
  try {
    if (!fs.existsSync(simStateDir)) fs.mkdirSync(simStateDir, { recursive: true });
    fs.writeFileSync(iec61850StatePath, JSON.stringify({ port, objects }, null, 2));
  } catch (e) {
    console.error('[iec61850 persist] Failed to save state:', e.message);
  }
}

function clearIec61850State() {
  try { if (fs.existsSync(iec61850StatePath)) fs.unlinkSync(iec61850StatePath); } catch {}
}

async function restoreIec61850Sim() {
  if (!fs.existsSync(iec61850StatePath)) return;
  let saved;
  try { saved = JSON.parse(fs.readFileSync(iec61850StatePath, 'utf8')); } catch { return; }
  const { port = 102, objects = [] } = saved;
  const key = `sim:iec61850:${port}`;
  if (simStore.has(key)) return;
  const model = {};
  for (const obj of objects) {
    if (obj.path) model[obj.path] = { type: obj.dataType || 'float', value: obj.value ?? '0' };
  }
  const server = new MmsServer(model);
  try {
    await server.start(parseInt(port));
    simStore.set(key, { type: 'iec61850_sim', server, model });
    console.log(`[iec61850 persist] Auto-restored IEC 61850 sim on port ${port} with ${objects.length} object(s)`);
  } catch (err) {
    console.error(`[iec61850 persist] Auto-restore failed on port ${port}:`, err.message);
  }
}

// ─── Session store ────────────────────────────────────────────────────────────
// key: "opc:host:port" | "mqtt:host:port" | "modbus:host:port:unitId"
const store = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [key, s] of store) {
    if (now - s.lastUsed > 15 * 60 * 1000) {
      closeSession(s);
      store.delete(key);
    }
  }
}, 60_000);

function closeSession(s) {
  try { s.close?.(); } catch {}
}

// ═══════════════════════════════════════════════════════════════════════════════
// OPC UA — uses node-opcua for full browse + read
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/opc/connect', async (req, res) => {
  const { host, port = 4840, endpointPath = '' } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const key = `opc:${host}:${port}`;
  if (store.has(key)) {
    store.get(key).lastUsed = Date.now();
    return res.json({ success: true, sessionId: key });
  }

  let opcua;
  try { opcua = require('node-opcua'); }
  catch { return res.status(500).json({ error: 'node-opcua package not available' }); }

  const endpointUrl = `opc.tcp://${host}:${port}${endpointPath}`;
  const client = opcua.OPCUAClient.create({
    endpointMustExist: false,
    connectionStrategy: { maxRetry: 0 },
    requestedSessionTimeout: 300_000,
  });

  const start = Date.now();
  try {
    await client.connect(endpointUrl);
    const session = await client.createSession();
    store.set(key, {
      type: 'opc', client, session, lastUsed: Date.now(),
      close: async () => { try { await session.close(); await client.disconnect(); } catch {} },
    });
    res.json({ success: true, sessionId: key, responseTime: Date.now() - start, endpoint: endpointUrl });
  } catch (err) {
    try { await client.disconnect(); } catch {}
    const msg = err.message.includes('ECONNREFUSED') ? 'Connection refused'
              : err.message.includes('ETIMEDOUT')    ? 'Connection timed out'
              : err.message;
    res.json({ success: false, error: msg, responseTime: Date.now() - start });
  }
});

router.post('/opc/browse', async (req, res) => {
  const { sessionId, nodeId = 'RootFolder' } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'opc') return res.status(404).json({ error: 'Session not found — reconnect' });
  s.lastUsed = Date.now();

  let opcua;
  try { opcua = require('node-opcua'); } catch { return res.status(500).json({ error: 'node-opcua unavailable' }); }

  try {
    const result = await s.session.browse(nodeId);
    if (!result || result.statusCode?.value !== 0) {
      return res.json({ success: false, error: `Browse failed: ${result?.statusCode?.name}` });
    }
    const nodes = (result.references || []).map(r => ({
      nodeId: r.nodeId.toString(),
      browseName: r.browseName?.name || '',
      displayName: r.displayName?.text || r.browseName?.name || '',
      nodeClass: r.nodeClass,
      isVariable: r.nodeClass === opcua.NodeClass.Variable,
      hasChildren: r.nodeClass === opcua.NodeClass.Object
                || r.nodeClass === opcua.NodeClass.View
                || r.nodeClass === opcua.NodeClass.ObjectType,
    }));
    res.json({ success: true, nodes });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/opc/read', async (req, res) => {
  const { sessionId, nodeIds } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'opc') return res.status(404).json({ error: 'Session not found — reconnect' });
  if (!Array.isArray(nodeIds) || nodeIds.length === 0) return res.status(400).json({ error: 'nodeIds required' });
  s.lastUsed = Date.now();

  let opcua;
  try { opcua = require('node-opcua'); } catch { return res.status(500).json({ error: 'node-opcua unavailable' }); }

  try {
    const nodesToRead = nodeIds.map(id => ({ nodeId: id, attributeId: opcua.AttributeIds.Value }));
    const results = await s.session.read(nodesToRead);
    const values = results.map((r, i) => ({
      nodeId: nodeIds[i],
      value: r.value?.value ?? null,
      dataType: r.value?.dataType?.key ?? '',
      statusCode: r.statusCode?.name ?? 'Unknown',
      timestamp: r.serverTimestamp ?? new Date().toISOString(),
    }));
    res.json({ success: true, values });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/opc/disconnect', async (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (s) { closeSession(s); store.delete(sessionId); }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// MQTT — subscribe to topics, buffer messages
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/mqtt/connect', (req, res) => {
  const { host, port = 1883, username, password, clientId } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const key = `mqtt:${host}:${port}`;

  // If already connected, return existing session
  if (store.has(key) && store.get(key).client?.connected) {
    store.get(key).lastUsed = Date.now();
    return res.json({ success: true, sessionId: key });
  }

  let mqtt;
  try { mqtt = require('mqtt'); }
  catch { return res.status(500).json({ error: 'mqtt package not available' }); }

  if (store.has(key)) { closeSession(store.get(key)); store.delete(key); }

  const start = Date.now();
  const id = clientId || `atstudio_${Math.random().toString(16).slice(2, 10)}`;
  const messages = [];   // { topic, payload, timestamp }
  const topicLatest = {}; // topic -> latest message (for topic list view)

  const client = mqtt.connect(`mqtt://${host}`, {
    port: parseInt(port, 10), clientId: id, connectTimeout: 5000, clean: true,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  });

  let settled = false;
  const finish = (result) => { if (!settled) { settled = true; res.json(result); } };
  const timer = setTimeout(() => {
    try { client.end(true); } catch {}
    finish({ success: false, error: 'Connection timed out' });
  }, 6000);

  client.on('connect', () => {
    clearTimeout(timer);
    client.subscribe('#', { qos: 0 });
    store.set(key, {
      type: 'mqtt', client, messages, topicLatest, lastUsed: Date.now(),
      close: () => { try { client.end(true); } catch {} },
    });
    finish({ success: true, sessionId: key, responseTime: Date.now() - start });
  });

  client.on('message', (topic, payload) => {
    const ts = new Date().toISOString();
    const val = payload.toString();
    messages.unshift({ topic, payload: val, timestamp: ts });
    topicLatest[topic] = { payload: val, timestamp: ts };
    if (messages.length > 500) messages.length = 500;
    const s = store.get(key);
    if (s) s.lastUsed = Date.now();
  });

  client.on('error', (err) => {
    clearTimeout(timer);
    try { client.end(true); } catch {}
    const msg = err.message.includes('ECONNREFUSED') ? 'Connection refused — is the broker running?'
              : err.message.includes('Not authorized')  ? 'Authentication failed'
              : err.message;
    finish({ success: false, error: msg });
  });
});

router.get('/mqtt/messages', (req, res) => {
  const { sessionId, filter = '', limit = 100 } = req.query;
  const s = store.get(sessionId);
  if (!s || s.type !== 'mqtt') return res.status(404).json({ error: 'Session not found' });
  s.lastUsed = Date.now();
  const connected = s.client?.connected ?? false;
  let msgs = s.messages;
  if (filter) msgs = msgs.filter(m => m.topic.includes(filter));
  res.json({ success: true, connected, messages: msgs.slice(0, parseInt(limit)), topicCount: Object.keys(s.topicLatest).length });
});

router.post('/mqtt/subscribe', (req, res) => {
  const { sessionId, topic } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'mqtt') return res.status(404).json({ error: 'Session not found' });
  s.lastUsed = Date.now();
  try {
    s.client.subscribe(topic, { qos: 0 });
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/mqtt/publish', (req, res) => {
  const { sessionId, topic, payload, qos = 0, retain = false } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'mqtt') return res.status(404).json({ error: 'Session not found' });
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  s.lastUsed = Date.now();
  try {
    s.client.publish(topic, String(payload ?? ''), { qos: parseInt(qos), retain: !!retain });
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/mqtt/disconnect', (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (s) { closeSession(s); store.delete(sessionId); }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Modbus TCP — connect then read registers on demand
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/modbus/connect', async (req, res) => {
  const { host, port = 502, unitId = 1 } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const key = `modbus:${host}:${port}:${unitId}`;
  if (store.has(key)) { closeSession(store.get(key)); store.delete(key); }

  const start = Date.now();

  // Use raw Modbus TCP to test + keep connection open
  const portNum = parseInt(port, 10);
  const uid = parseInt(unitId, 10);

  const req_buf = Buffer.alloc(12);
  req_buf.writeUInt16BE(0x0001, 0);
  req_buf.writeUInt16BE(0x0000, 2);
  req_buf.writeUInt16BE(0x0006, 4);
  req_buf.writeUInt8(uid,       6);
  req_buf.writeUInt8(0x03,      7);
  req_buf.writeUInt16BE(0x0000, 8);
  req_buf.writeUInt16BE(0x0001, 10);

  try {
    await new Promise((resolve, reject) => {
      const socket = new net.Socket();
      socket.setTimeout(5000);
      socket.connect(portNum, host, () => socket.write(req_buf));
      socket.on('data', () => { socket.destroy(); resolve(); });
      socket.on('timeout', () => { socket.destroy(); reject(new Error('Timed out')); });
      socket.on('error', reject);
    });

    // Use modbus-serial for persistent reads
    let ModbusRTU;
    try { ModbusRTU = require('modbus-serial'); } catch { return res.status(500).json({ error: 'modbus-serial unavailable' }); }

    const client = new ModbusRTU();
    client.setTimeout(4000);
    await client.connectTCP(host, { port: portNum });
    client.setID(uid);

    store.set(key, {
      type: 'modbus', client, host, portNum, uid, lastUsed: Date.now(),
      close: () => { try { client.close(); } catch {} },
    });
    res.json({ success: true, sessionId: key, responseTime: Date.now() - start });
  } catch (err) {
    const msg = err.message.includes('ECONNREFUSED') ? 'Connection refused'
              : err.message.includes('ETIMEDOUT') || err.message.includes('Timed out') ? 'Connection timed out'
              : err.message;
    res.json({ success: false, error: msg, responseTime: Date.now() - start });
  }
});

router.post('/modbus/read', async (req, res) => {
  const { sessionId, fc = 3, address = 0, count = 10 } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'modbus') return res.status(404).json({ error: 'Session not found — reconnect' });
  s.lastUsed = Date.now();

  const fcNum = parseInt(fc, 10);
  const addrNum = parseInt(address, 10);
  const countNum = Math.min(parseInt(count, 10), 125);

  try {
    let result;
    if (fcNum === 1) result = await s.client.readCoils(addrNum, countNum);
    else if (fcNum === 2) result = await s.client.readDiscreteInputs(addrNum, countNum);
    else if (fcNum === 3) result = await s.client.readHoldingRegisters(addrNum, countNum);
    else if (fcNum === 4) result = await s.client.readInputRegisters(addrNum, countNum);
    else return res.status(400).json({ error: 'Invalid function code (use 1,2,3,4)' });

    const ts = new Date().toISOString();
    const data = result.data || [];
    const values = data.map((v, i) => ({ address: addrNum + i, value: v, timestamp: ts }));
    res.json({ success: true, values });
  } catch (err) {
    // Try to reconnect on next request
    res.json({ success: false, error: err.message });
  }
});

router.post('/modbus/disconnect', (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (s) { closeSession(s); store.delete(sessionId); }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// EtherNet/IP — Logix tag browser + read
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/enip/connect', async (req, res) => {
  const { host, port = 44818, slot = 0 } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const key = `enip:${host}:${port}:${slot}`;
  if (store.has(key)) { closeSession(store.get(key)); store.delete(key); }

  let EthernetIP;
  try { EthernetIP = require('ethernet-ip'); }
  catch { return res.status(500).json({ error: 'ethernet-ip package not available' }); }

  const { Controller } = EthernetIP;
  const plc = new Controller();
  const start = Date.now();

  try {
    await plc.connect(host, parseInt(slot));
    store.set(key, {
      type: 'enip', plc, EthernetIP, lastUsed: Date.now(),
      close: () => { try { plc.destroy(); } catch {} },
    });
    res.json({ success: true, sessionId: key, responseTime: Date.now() - start });
  } catch (err) {
    try { plc.destroy(); } catch {}
    const msg = err.message.includes('ECONNREFUSED') ? 'Connection refused'
              : err.message.includes('ETIMEDOUT') || err.message.includes('timed out') ? 'Connection timed out'
              : err.message;
    res.json({ success: false, error: msg, responseTime: Date.now() - start });
  }
});

router.post('/enip/tags', async (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'enip') return res.status(404).json({ error: 'Session not found — reconnect' });
  s.lastUsed = Date.now();

  try {
    await s.plc.getTagList();
    const tags = [];
    s.plc.tagList.forEach((tag, name) => {
      tags.push({ name, type: tag.type?.name || String(tag.type ?? '') });
    });
    tags.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ success: true, tags });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/enip/read', async (req, res) => {
  const { sessionId, tagNames } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'enip') return res.status(404).json({ error: 'Session not found — reconnect' });
  if (!Array.isArray(tagNames) || tagNames.length === 0) return res.status(400).json({ error: 'tagNames required' });
  s.lastUsed = Date.now();

  const { Tag } = s.EthernetIP;
  const ts = new Date().toISOString();

  try {
    const values = await Promise.all(tagNames.map(async name => {
      const tag = new Tag(name);
      s.plc.addTag(tag);
      try {
        await s.plc.readTag(tag);
        return { name, value: tag.value, type: tag.type?.name || String(tag.type ?? ''), timestamp: ts };
      } catch (e) {
        return { name, value: null, type: '', timestamp: ts, error: e.message };
      } finally {
        s.plc.removeTag(tag);
      }
    }));
    res.json({ success: true, values });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/enip/disconnect', (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (s) { closeSession(s); store.delete(sessionId); }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PROFINET / S7 — Siemens S7-300/400/1200/1500 via nodes7
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/s7/connect', async (req, res) => {
  const { host, port = 102, rack = 0, slot = 1 } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const key = `s7:${host}:${port}:${rack}:${slot}`;
  if (store.has(key)) { closeSession(store.get(key)); store.delete(key); }

  let NodeS7;
  try { NodeS7 = require('nodes7'); }
  catch { return res.status(500).json({ error: 'nodes7 package not available' }); }

  const conn = new NodeS7({ silent: true });
  const start = Date.now();

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { conn.dropConnection(); } catch {}
        reject(new Error('Connection timed out'));
      }, 8000);
      conn.initiateConnection({ port: parseInt(port), host, rack: parseInt(rack), slot: parseInt(slot) }, (err) => {
        clearTimeout(timer);
        if (err) { try { conn.dropConnection(); } catch {}; reject(new Error(`Connection failed (code ${err})`)); }
        else resolve();
      });
    });

    store.set(key, {
      type: 's7', conn, lastUsed: Date.now(),
      close: () => { try { conn.dropConnection(); } catch {} },
    });
    res.json({ success: true, sessionId: key, responseTime: Date.now() - start });
  } catch (err) {
    const msg = err.message.includes('ECONNREFUSED') ? 'Connection refused'
              : err.message.includes('timed out') ? 'Connection timed out'
              : err.message;
    res.json({ success: false, error: msg, responseTime: Date.now() - start });
  }
});

router.post('/s7/read', async (req, res) => {
  const { sessionId, variables } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 's7') return res.status(404).json({ error: 'Session not found — reconnect' });
  if (!Array.isArray(variables) || variables.length === 0) return res.status(400).json({ error: 'variables required' });
  s.lastUsed = Date.now();

  try {
    const vals = await new Promise((resolve, reject) => {
      s.conn.addItems(variables);
      s.conn.readAllItems((err, values) => {
        s.conn.removeItems(variables);
        if (err) reject(new Error('Read error'));
        else resolve(values);
      });
    });

    const ts = new Date().toISOString();
    const results = variables.map(v => ({ variable: v, value: vals[v] ?? null, timestamp: ts }));
    res.json({ success: true, values: results });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/s7/disconnect', (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (s) { closeSession(s); store.delete(sessionId); }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// IEC 61850 MMS — data model browser and read (pure Node.js MMS client)
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/iec61850/connect', async (req, res) => {
  const { host, port = 102 } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const key = `iec61850:${host}:${port}`;
  if (store.has(key)) {
    store.get(key).lastUsed = Date.now();
    return res.json({ success: true, sessionId: key });
  }

  const start = Date.now();
  try {
    const client = new MmsClient();
    await client.connect(host, parseInt(port));
    store.set(key, {
      type: 'iec61850', client, lastUsed: Date.now(),
      close: () => client.destroy(),
    });
    res.json({ success: true, sessionId: key, responseTime: Date.now() - start });
  } catch (err) {
    const msg = err.message.includes('timeout') ? 'Connection timed out'
              : err.message.includes('ECONNREFUSED') ? 'Connection refused'
              : err.message;
    res.json({ success: false, error: msg, responseTime: Date.now() - start });
  }
});

router.post('/iec61850/browse', async (req, res) => {
  const { sessionId, path: nodePath } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'iec61850') return res.status(404).json({ error: 'Session not found — reconnect' });
  s.lastUsed = Date.now();

  try {
    const path = nodePath || '';
    const slashParts = path ? path.split('/') : [];

    if (slashParts.length === 0) {
      // Root: list logical devices (MMS domains)
      const domains = await s.client.getNameList(9, null);
      return res.json({ success: true, nodes: domains.map(d => ({ path: d, name: d, type: 'LD', hasChildren: true })) });
    }

    // Get all full variable names in the domain (e.g. "MMXU1.PhV.phsA.cVal.mag.f")
    const domain = slashParts[0];
    const allVars = await s.client.getNameList(0, domain);

    if (slashParts.length === 1) {
      // LN level: extract unique LN names (first dot-segment)
      const lns = [...new Set(allVars.map(v => v.split('.')[0]))];
      return res.json({ success: true, nodes: lns.map(ln => ({
        path: `${domain}/${ln}`, name: ln, type: 'LN', hasChildren: true,
      })) });
    }

    // Deeper levels: slashParts[1..] joined with '.' gives the dot-path so far
    // e.g. path "TEMPLATE/MMXU1/PhV" → relPath "MMXU1.PhV"
    const relPath = slashParts.slice(1).join('.');
    const prefix = relPath + '.';
    const filtered = allVars.filter(v => v.startsWith(prefix));
    if (filtered.length === 0) return res.json({ success: true, nodes: [] });

    const nextSegs = [...new Set(filtered.map(v => v.slice(prefix.length).split('.')[0]))];
    return res.json({ success: true, nodes: nextSegs.map(seg => {
      const childRelPath = `${relPath}.${seg}`;
      const isLeaf = !allVars.some(v => v.startsWith(`${childRelPath}.`));
      return {
        path: `${domain}/${relPath}/${seg}`,
        name: seg,
        hasChildren: !isLeaf,
        isReadable: isLeaf,
      };
    }) });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/iec61850/read', async (req, res) => {
  const { sessionId, references } = req.body;
  const s = store.get(sessionId);
  if (!s || s.type !== 'iec61850') return res.status(404).json({ error: 'Session not found — reconnect' });
  if (!Array.isArray(references) || references.length === 0) return res.status(400).json({ error: 'references required' });
  s.lastUsed = Date.now();

  try {
    // Convert browse paths (DOMAIN/LN/DO/DA/…) to MMS paths (DOMAIN/LN.DO.DA…)
    // Also handles legacy $ notation from real IEC 61850 devices.
    const toMmsPath = (r) => {
      const si = r.indexOf('/');
      if (si < 0) return r;
      return r.slice(0, si + 1) + r.slice(si + 1).replace(/\//g, '.').replace(/\$/g, '.');
    };
    const paths = references.map(toMmsPath);
    const results = await s.client.read(paths);
    const ts = new Date().toISOString();
    const values = references.map((ref, i) => ({
      reference: ref,
      value: results[i]?.error ? null : results[i]?.value ?? null,
      error: results[i]?.error || null,
      timestamp: ts,
    }));
    res.json({ success: true, values });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/iec61850/disconnect', (req, res) => {
  const { sessionId } = req.body;
  const s = store.get(sessionId);
  if (s) { closeSession(s); store.delete(sessionId); }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// SNMP — walk / get / set
// ═══════════════════════════════════════════════════════════════════════════════

function makeSnmpSession(snmp, host, port, community, version) {
  const verMap = { '1': snmp.Version1, '2c': snmp.Version2c };
  return snmp.createSession(host, community, {
    port: parseInt(port) || 161,
    version: verMap[version] ?? snmp.Version2c,
    timeout: 5000,
    retries: 1,
  });
}

router.post('/snmp/walk', (req, res) => {
  const { host, port = 161, community = 'public', version = '2c', oid = '1.3.6.1.2.1.1' } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  let snmp;
  try { snmp = require('net-snmp'); }
  catch { return res.status(500).json({ error: 'net-snmp package not available' }); }

  const session = makeSnmpSession(snmp, host, port, community, version);
  const results = [];

  session.walk(oid, 20,
    (varbinds) => {
      for (const vb of varbinds) {
        if (!snmp.isVarbindError(vb)) {
          let value;
          try { value = vb.value instanceof Buffer ? vb.value.toString('utf8') : String(vb.value); }
          catch { value = String(vb.value); }
          results.push({ oid: vb.oid, type: snmp.ObjectType[vb.type] ?? String(vb.type), value });
        }
      }
    },
    (err) => {
      session.close();
      if (err && results.length === 0) {
        return res.json({ success: false, error: err.message.includes('Timeout') ? 'Request timed out — check host and community string' : err.message });
      }
      res.json({ success: true, results });
    }
  );
});

router.post('/snmp/get', (req, res) => {
  const { host, port = 161, community = 'public', version = '2c', oids } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });
  if (!Array.isArray(oids) || oids.length === 0) return res.status(400).json({ error: 'oids required' });

  let snmp;
  try { snmp = require('net-snmp'); } catch { return res.status(500).json({ error: 'net-snmp unavailable' }); }

  const session = makeSnmpSession(snmp, host, port, community, version);
  session.get(oids, (err, varbinds) => {
    session.close();
    if (err) return res.json({ success: false, error: err.message.includes('Timeout') ? 'Request timed out' : err.message });
    const results = varbinds.map(vb => ({
      oid: vb.oid,
      type: snmp.ObjectType[vb.type] ?? String(vb.type),
      value: snmp.isVarbindError(vb) ? `Error: ${snmp.varbindError(vb)}` : (vb.value instanceof Buffer ? vb.value.toString('utf8') : String(vb.value)),
    }));
    res.json({ success: true, results });
  });
});

router.post('/snmp/set', (req, res) => {
  const { host, port = 161, community = 'public', version = '2c', oid, value, type = 'OctetString' } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });
  if (!oid) return res.status(400).json({ error: 'OID required' });

  let snmp;
  try { snmp = require('net-snmp'); } catch { return res.status(500).json({ error: 'net-snmp unavailable' }); }

  const typeMap = {
    OctetString: snmp.ObjectType.OctetString,
    Integer: snmp.ObjectType.Integer,
    Gauge: snmp.ObjectType.Gauge,
    Counter: snmp.ObjectType.Counter,
    TimeTicks: snmp.ObjectType.TimeTicks,
    IpAddress: snmp.ObjectType.IpAddress,
  };

  const intTypes = new Set(['Integer', 'Gauge', 'Counter', 'TimeTicks']);
  const varbind = {
    oid,
    type: typeMap[type] ?? snmp.ObjectType.OctetString,
    value: intTypes.has(type) ? parseInt(value) : (type === 'IpAddress' ? value : Buffer.from(String(value ?? ''))),
  };

  const session = makeSnmpSession(snmp, host, port, community, version);
  session.set([varbind], (err) => {
    session.close();
    if (err) return res.json({ success: false, error: err.message });
    res.json({ success: true });
  });
});

// ─── Ping (TCP connect — no root required, works across most firewalls) ──────
// Tries a TCP connection on the given port (default 80).
// ECONNREFUSED = host is alive (port closed but reachable).
// Timeout / EHOSTUNREACH = host is unreachable.
router.post('/ping', (req, res) => {
  const { host, port = 80 } = req.body;
  if (!host) return res.status(400).json({ error: 'Host required' });

  const start  = Date.now();
  const sock   = new net.Socket();
  let settled  = false;

  const done = (alive, message) => {
    if (settled) return;
    settled = true;
    try { sock.destroy(); } catch {}
    res.json({ alive, rtt: alive ? Date.now() - start : null, message });
  };

  sock.setTimeout(2500);
  sock.once('connect',  ()    => done(true,  `Reachable (TCP:${port} open, ${Date.now() - start}ms)`));
  sock.once('timeout',  ()    => done(false, 'No response (timed out)'));
  sock.once('error',    (err) => {
    if (err.code === 'ECONNREFUSED') done(true, `Reachable (TCP:${port} refused, ${Date.now() - start}ms)`);
    else done(false, err.message);
  });
  sock.connect(Number(port), host);
});

// ═══════════════════════════════════════════════════════════════════════════════
// Simulation servers — run local protocol servers for testing
// ═══════════════════════════════════════════════════════════════════════════════

const simStore = new Map();

// ── Modbus TCP Simulation ─────────────────────────────────────────────────────

function normalizeModbusAddr(type, rawAddr) {
  const addr = parseInt(rawAddr) || 0;
  if (type === 'HR' && addr >= 40001) return addr - 40001;
  if (type === 'IR' && addr >= 30001) return addr - 30001;
  if (type === 'DI' && addr >= 10001) return addr - 10001;
  return addr;
}

function applyModbusItems(table, items) {
  table.HR = {}; table.IR = {}; table.CO = {}; table.DI = {};
  for (const it of (items || [])) {
    const t = (it.type || 'HR').toUpperCase();
    if (t in table) table[t][normalizeModbusAddr(t, it.addr)] = Number(it.value) || 0;
  }
}

router.post('/sim/modbus/start', async (req, res) => {
  const { port = 5020, unitId = 1, items = [] } = req.body;
  let modbus;
  try { modbus = require('modbus-serial'); }
  catch { return res.status(500).json({ error: 'modbus-serial not available' }); }

  const key = `sim:modbus:${port}`;
  if (simStore.has(key)) {
    const sim = simStore.get(key);
    applyModbusItems(sim.table, items);
    return res.json({ success: true, running: true, key });
  }

  const table = { HR: {}, IR: {}, CO: {}, DI: {} };
  applyModbusItems(table, items);

  const vector = {
    getHoldingRegister: (addr) => table.HR[addr] ?? 0,
    getInputRegister:   (addr) => table.IR[addr] ?? 0,
    getCoil:            (addr) => !!(table.CO[addr]),
    getDiscreteInput:   (addr) => !!(table.DI[addr]),
    setRegister: (addr, value) => { table.HR[addr] = value; },
    setCoil:     (addr, value) => { table.CO[addr] = value ? 1 : 0; },
  };

  try {
    const server = new modbus.ServerTCP(vector, {
      host: '0.0.0.0', port: parseInt(port), debug: false, unitID: parseInt(unitId),
    });
    // ServerTCP binds asynchronously — wait for listening or error
    await new Promise((resolve, reject) => {
      const onError = (err) => { server.close(); reject(err); };
      server.on('error', onError);
      // modbus-serial wraps net.Server; the underlying server emits 'listening'
      const underlying = server._server || server.server;
      if (underlying) {
        underlying.once('listening', () => { server.off('error', onError); resolve(); });
        underlying.once('error', onError);
      } else {
        // Fallback: short delay then assume success
        setTimeout(resolve, 300);
        server.on('error', onError);
      }
    });
    simStore.set(key, { type: 'modbus', server, table, port: parseInt(port) });
    res.json({ success: true, running: true, key, hint: `localhost:${port}` });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/sim/modbus/set', (req, res) => {
  const { key, items } = req.body;
  const sim = simStore.get(key);
  if (!sim || sim.type !== 'modbus') return res.status(404).json({ error: 'Simulation not found' });
  applyModbusItems(sim.table, items || []);
  res.json({ success: true });
});

router.post('/sim/modbus/stop', (req, res) => {
  const { key } = req.body;
  const sim = simStore.get(key);
  if (sim) { try { sim.server.close(); } catch {}; simStore.delete(key); }
  res.json({ success: true });
});

// ── MQTT Publisher Simulation ─────────────────────────────────────────────────

router.post('/sim/mqtt/start', async (req, res) => {
  const { brokerUrl, jobs = [] } = req.body;
  if (!brokerUrl) return res.status(400).json({ error: 'Broker URL required' });

  let mqttLib;
  try { mqttLib = require('mqtt'); }
  catch { return res.status(500).json({ error: 'mqtt not available' }); }

  const key = `sim:mqtt:${brokerUrl}`;
  if (simStore.has(key)) {
    const old = simStore.get(key);
    old.timers.forEach(t => clearInterval(t));
    try { old.client.end(true); } catch {}
    simStore.delete(key);
  }

  try {
    const client = mqttLib.connect(brokerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Connection timed out')), 6000);
      client.once('connect', () => { clearTimeout(t); resolve(); });
      client.once('error',   (e) => { clearTimeout(t); reject(new Error(e.message)); });
    });

    // Keep mutable jobs array in simStore so /sim/mqtt/set can update payloads live
    const sim = { type: 'mqtt_sim', client, timers: [], brokerUrl, jobs: jobs.map(j => ({ ...j })) };
    sim.timers = sim.jobs
      .filter(j => j.topic && parseInt(j.intervalMs) > 0)
      .map((_, idx) => setInterval(
        () => { const j = sim.jobs[idx]; if (j && client.connected) client.publish(j.topic, String(j.payload ?? ''), { qos: parseInt(j.qos) || 0 }); },
        parseInt(sim.jobs[idx].intervalMs)
      ));

    simStore.set(key, sim);
    res.json({ success: true, key, jobCount: sim.timers.length });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/sim/mqtt/set', (req, res) => {
  const { key, topic, payload } = req.body;
  const sim = simStore.get(key);
  if (!sim || sim.type !== 'mqtt_sim') return res.status(404).json({ error: 'Simulation not found' });
  const job = sim.jobs.find(j => j.topic === topic);
  if (job) job.payload = String(payload ?? '');
  res.json({ success: true });
});

router.post('/sim/mqtt/stop', (req, res) => {
  const { key } = req.body;
  const sim = simStore.get(key);
  if (sim) {
    sim.timers?.forEach(t => clearInterval(t));
    try { sim.client?.end(true); } catch {}
    simStore.delete(key);
  }
  res.json({ success: true });
});

// ── OPC UA Server Simulation ──────────────────────────────────────────────────

router.post('/sim/opcua/start', async (req, res) => {
  const { port = 4841, variables = [] } = req.body;
  let opcua;
  try { opcua = require('node-opcua'); }
  catch { return res.status(500).json({ error: 'node-opcua not available' }); }

  const key = `sim:opcua:${port}`;
  if (simStore.has(key)) {
    const sim = simStore.get(key);
    for (const v of variables) {
      if (v.nodeId in sim.values) sim.values[v.nodeId] = v.value ?? sim.values[v.nodeId];
    }
    return res.json({ success: true, key, endpoint: sim.endpoint });
  }

  try {
    const server = new opcua.OPCUAServer({ port: parseInt(port), resourcePath: '/UA/Sim' });
    await server.initialize();

    const addressSpace = server.engine.addressSpace;
    const namespace    = addressSpace.getOwnNamespace();
    const simObj = namespace.addObject({
      organizedBy: addressSpace.rootFolder.objects,
      browseName: 'SimVariables',
    });

    const values = {};
    const timers = [];

    for (const v of variables) {
      const dtName = v.dataType || 'Double';
      const dt     = opcua.DataType[dtName] ?? opcua.DataType.Double;
      values[v.nodeId] = v.value ?? 0;

      namespace.addVariable({
        componentOf: simObj,
        browseName:  v.name || v.nodeId,
        nodeId:      `s=${v.nodeId}`,
        dataType:    dtName,
        value: {
          get: () => new opcua.Variant({ dataType: dt, value: values[v.nodeId] }),
          set: (variant) => { values[v.nodeId] = variant.value; return opcua.StatusCodes.Good; },
        },
      });

      if (parseInt(v.updateMs) > 0) {
        const range = v.range ?? 1;
        timers.push(setInterval(() => {
          values[v.nodeId] = (Number(values[v.nodeId]) || 0) + (Math.random() - 0.5) * range * 0.1;
        }, parseInt(v.updateMs)));
      }
    }

    await server.start();
    const endpoint = `opc.tcp://localhost:${port}/UA/Sim`;
    simStore.set(key, { type: 'opcua', server, values, timers, endpoint });
    res.json({ success: true, key, endpoint });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/sim/opcua/set', (req, res) => {
  const { key, nodeId, value } = req.body;
  const sim = simStore.get(key);
  if (!sim || sim.type !== 'opcua') return res.status(404).json({ error: 'Simulation not found' });
  sim.values[nodeId] = value;
  res.json({ success: true });
});

router.post('/sim/opcua/stop', async (req, res) => {
  const { key } = req.body;
  const sim = simStore.get(key);
  if (sim) {
    sim.timers?.forEach(t => clearInterval(t));
    try { await sim.server.shutdown(0); } catch {}
    simStore.delete(key);
  }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// IEC 61850 MMS Simulator
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/sim/iec61850/start', async (req, res) => {
  const { port = 102, objects = [] } = req.body;

  const key = `sim:iec61850:${port}`;
  if (simStore.has(key)) {
    const sim = simStore.get(key);
    return res.json({ success: true, key, hint: `localhost:${port}` });
  }

  const model = {};
  for (const obj of objects) {
    if (obj.path) model[obj.path] = { type: obj.dataType || 'float', value: obj.value ?? '0' };
  }

  const server = new MmsServer(model);
  try {
    await server.start(parseInt(port));
    simStore.set(key, { type: 'iec61850_sim', server, model });
    saveIec61850State(parseInt(port), objects);
    res.json({ success: true, key, hint: `localhost:${port}` });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/sim/iec61850/set', (req, res) => {
  const { key, path, value } = req.body;
  const sim = simStore.get(key);
  if (!sim || sim.type !== 'iec61850_sim') return res.status(404).json({ error: 'Simulation not found' });
  sim.server.setValue(path, String(value ?? ''));
  sim.model[path] && (sim.model[path].value = String(value ?? ''));
  res.json({ success: true });
});

router.post('/sim/iec61850/stop', async (req, res) => {
  const { key } = req.body;
  const sim = simStore.get(key);
  if (sim) {
    try { await sim.server.stop(); } catch {}
    simStore.delete(key);
    clearIec61850State();
  }
  res.json({ success: true });
});

// Auto-restore IEC 61850 sim from last saved state (runs once at module load)
restoreIec61850Sim().catch(() => {});

module.exports = router;
