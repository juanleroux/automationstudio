import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  CheckCircle, XCircle, Loader, ChevronRight, ChevronDown,
  Plus, Trash2, RefreshCw, Circle, MoreHorizontal,
} from 'lucide-react';
import {
  connectOpc, browseOpc, readOpc, disconnectOpc,
  connectMqtt, mqttMessages, publishMqtt, disconnectMqtt,
  connectModbus, readModbus, disconnectModbus,
  connectEnip, enipTags, readEnip, disconnectEnip,
  connectS7, readS7, disconnectS7,
  snmpWalk, snmpGet, snmpSet,
  connectIec61850, browseIec61850, readIec61850, disconnectIec61850,
  startSimModbus, setSimModbus, stopSimModbus,
  startSimMqtt, setSimMqtt, stopSimMqtt,
  startSimOpcua, setSimOpcua, stopSimOpcua,
  startSimIec61850, setSimIec61850, stopSimIec61850,
} from '../../api/client';

// ─── Shared ───────────────────────────────────────────────────────────────────

function StatusDot({ connected, connecting }) {
  if (connecting) return <Loader size={13} style={{ color: 'var(--text-muted)', animation: 'spin 1s linear infinite' }} />;
  return <Circle size={10} fill={connected ? '#22c55e' : '#6b7280'} style={{ color: connected ? '#22c55e' : '#6b7280', flexShrink: 0 }} />;
}

function SectionLabel({ children, right }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0 }}>
      <span style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--text-muted)' }}>{children}</span>
      {right && <span>{right}</span>}
    </div>
  );
}

function DockerHint({ host }) {
  const isLocal = /^(localhost|127\.0\.0\.1|::1)$/i.test((host || '').trim());
  if (!isLocal) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 14px', background: 'rgba(234,179,8,0.08)', borderBottom: '1px solid rgba(234,179,8,0.25)', fontSize: 11, color: '#ca8a04', flexShrink: 0 }}>
      <span style={{ fontWeight: 600, flexShrink: 0 }}>Docker tip:</span>
      <span>
        <code style={{ background: 'rgba(234,179,8,0.15)', padding: '1px 4px', borderRadius: 3 }}>localhost</code>
        {' '}refers to the container. To reach your host machine use{' '}
        <code style={{ background: 'rgba(234,179,8,0.15)', padding: '1px 4px', borderRadius: 3 }}>host.docker.internal</code>
        {' '}(Docker Desktop) or your host's LAN IP.
      </span>
    </div>
  );
}

function ErrorBanner({ error, onDismiss }) {
  if (!error) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', background: 'rgba(229,83,83,0.08)', borderBottom: '1px solid rgba(229,83,83,0.25)', fontSize: 12, color: '#e55353', flexShrink: 0 }}>
      <XCircle size={13} style={{ flexShrink: 0 }} />
      <span style={{ flex: 1 }}>{error}</span>
      {onDismiss && <button onClick={onDismiss} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#e55353', padding: 0 }}>✕</button>}
    </div>
  );
}

function IconBtn({ icon: Icon, title, onClick, disabled, style }) {
  return (
    <button
      title={title}
      onClick={onClick}
      disabled={disabled}
      style={{
        background: 'none', border: 'none', cursor: disabled ? 'not-allowed' : 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: disabled ? 'var(--text-disabled)' : 'var(--text-muted)',
        padding: 4, borderRadius: 4, ...style,
      }}
    >
      <Icon size={14} />
    </button>
  );
}

const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString() : '';
const fmtVal = (v) => {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

// ─── Split pane ───────────────────────────────────────────────────────────────

function SplitPane({ top, bottom, defaultTopPct = 50 }) {
  const [topPct, setTopPct] = useState(defaultTopPct);
  const containerRef = useRef(null);
  const dragRef = useRef(false);

  const startDrag = useCallback((e) => {
    e.preventDefault();
    dragRef.current = true;
    const onMove = (ev) => {
      if (!dragRef.current || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      setTopPct(Math.min(80, Math.max(20, ((ev.clientY - rect.top) / rect.height) * 100)));
    };
    const onUp = () => { dragRef.current = false; window.removeEventListener('mousemove', onMove); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp, { once: true });
  }, []);

  return (
    <div ref={containerRef} style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div style={{ height: `calc(${topPct}% - 2px)`, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {top}
      </div>
      <div onMouseDown={startDrag}
        style={{ height: 5, background: 'var(--border)', cursor: 'row-resize', flexShrink: 0, userSelect: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ width: 36, height: 2, borderRadius: 1, background: 'var(--text-disabled)' }} />
      </div>
      <div style={{ height: `calc(${100 - topPct}% - 3px)`, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {bottom}
      </div>
    </div>
  );
}

// ─── OPC UA tab ───────────────────────────────────────────────────────────────

function OpcTree({ sessionId, onAddMonitor }) {
  const [tree, setTree]       = useState([{ nodeId: 'RootFolder', displayName: 'Root', hasChildren: true, isVariable: false, expanded: false, children: null }]);
  const [loading, setLoading] = useState(null); // nodeId being loaded

  const toggle = async (path, node) => {
    if (!node.hasChildren) return;
    if (node.expanded) {
      setTree(prev => collapse(prev, path));
      return;
    }
    setLoading(node.nodeId);
    try {
      const r = await browseOpc({ sessionId, nodeId: node.nodeId });
      setTree(prev => expand(prev, path, r.success ? r.nodes : []));
    } catch {}
    setLoading(null);
  };

  const collapse = (nodes, [idx, ...rest]) =>
    nodes.map((n, i) => i !== idx ? n : rest.length ? { ...n, children: collapse(n.children, rest) } : { ...n, expanded: false });

  const expand = (nodes, [idx, ...rest], children) =>
    nodes.map((n, i) => i !== idx ? n : rest.length ? { ...n, children: expand(n.children, rest, children) } : { ...n, expanded: true, children });

  const renderNodes = (nodes, path = []) => nodes.map((node, i) => {
    const myPath = [...path, i];
    const depth = path.length;
    return (
      <div key={node.nodeId}>
        <div
          style={{ display: 'flex', alignItems: 'center', padding: `3px 12px 3px ${12 + depth * 16}px`, gap: 4, cursor: node.hasChildren ? 'pointer' : 'default' }}
          onClick={() => toggle(myPath, node)}
        >
          <span style={{ width: 14, flexShrink: 0, display: 'flex', alignItems: 'center', color: 'var(--text-muted)' }}>
            {node.hasChildren
              ? (node.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />)
              : <span style={{ width: 12 }} />}
          </span>
          {loading === node.nodeId
            ? <Loader size={11} style={{ animation: 'spin 1s linear infinite', color: 'var(--text-muted)', flexShrink: 0 }} />
            : <Circle size={8} fill={node.isVariable ? 'var(--accent)' : 'transparent'} style={{ color: 'var(--border)', flexShrink: 0 }} />}
          <span style={{ fontSize: 12, color: 'var(--text-primary)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {node.displayName || node.browseName}
          </span>
          <span style={{ fontSize: 10, color: 'var(--text-disabled)', marginRight: 4, flexShrink: 0 }}>{node.nodeId}</span>
          {node.isVariable && (
            <button
              title="Add to monitored items"
              onClick={e => { e.stopPropagation(); onAddMonitor(node); }}
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', color: 'var(--accent)' }}
            >
              <Plus size={12} />
            </button>
          )}
        </div>
        {node.expanded && node.children && renderNodes(node.children, myPath)}
      </div>
    );
  });

  return (
    <div style={{ flex: 1, overflowY: 'auto', fontSize: 12 }}>
      {renderNodes(tree)}
    </div>
  );
}

function OpcTab() {
  const [host, setHost]         = useState('host.docker.internal');
  const [port, setPort]         = useState('4840');
  const [path, setPath]         = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [sessionId, setSessionId]   = useState(null);
  const [error, setError]           = useState(null);
  const [monitored, setMonitored]   = useState([]); // [{ nodeId, displayName, value, statusCode, timestamp }]
  const [polling, setPolling]       = useState(false);
  const pollRef = useRef(null);

  const connected = !!sessionId;

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      const r = await connectOpc({ host: host.trim(), port, endpointPath: path.trim(), username, password });
      if (r.success) setSessionId(r.sessionId);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setConnecting(false);
  };

  const disconnect = async () => {
    if (sessionId) { try { await disconnectOpc({ sessionId }); } catch {} }
    setSessionId(null); setMonitored([]); clearInterval(pollRef.current); setPolling(false);
  };

  const addMonitor = (node) => {
    setMonitored(prev => prev.find(m => m.nodeId === node.nodeId)
      ? prev
      : [...prev, { nodeId: node.nodeId, displayName: node.displayName, value: null, statusCode: null, timestamp: null }]);
  };

  const refreshValues = useCallback(async () => {
    if (!sessionId || monitored.length === 0) return;
    try {
      const r = await readOpc({ sessionId, nodeIds: monitored.map(m => m.nodeId) });
      if (r.success) {
        setMonitored(prev => prev.map((m, i) => ({ ...m, ...(r.values[i] || {}) })));
      }
    } catch {}
  }, [sessionId, monitored]);

  useEffect(() => {
    if (polling && sessionId && monitored.length > 0) {
      pollRef.current = setInterval(refreshValues, 2000);
      return () => clearInterval(pollRef.current);
    }
    clearInterval(pollRef.current);
  }, [polling, sessionId, monitored.length, refreshValues]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Connection row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Host / IP" value={host} onChange={e => setHost(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 72 }}  placeholder="Port"    value={port} onChange={e => setPort(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 140 }} placeholder="Endpoint path (optional)" value={path} onChange={e => setPath(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 100 }} placeholder="Username" value={username} onChange={e => setUsername(e.target.value)} disabled={connected} autoComplete="off" />
        <input className="input" style={{ width: 100 }} placeholder="Password" type="password" value={password} onChange={e => setPassword(e.target.value)} disabled={connected} autoComplete="off" />
        <button
          className={`btn ${connected ? 'btn-secondary' : 'btn-primary'}`}
          style={{ flexShrink: 0 }}
          onClick={connected ? disconnect : connect}
          disabled={connecting || (!connected && !host.trim())}
        >
          {connected ? 'Disconnect' : 'Connect'}
        </button>
        <StatusDot connected={connected} connecting={connecting} />
        {connected && <span style={{ fontSize: 11, color: '#22c55e' }}>Connected</span>}
      </div>

      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {!connected ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-disabled)', fontSize: 13 }}>
          Enter connection details and click Connect
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {/* Browser */}
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <SectionLabel>Browser <span style={{ fontSize: 10, color: 'var(--text-disabled)', fontWeight: 400 }}>· Click ● to add variable to monitored items</span></SectionLabel>
            <OpcTree sessionId={sessionId} onAddMonitor={addMonitor} />
          </div>

          {/* Monitored items */}
          <div style={{ height: 220, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--border)' }}>
            <SectionLabel right={
              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                <button className={`btn btn-ghost`} style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => setPolling(p => !p)}>
                  {polling ? '⏸ Pause' : '▶ Auto 2s'}
                </button>
                <IconBtn icon={RefreshCw} title="Refresh now" onClick={refreshValues} disabled={monitored.length === 0} />
                <IconBtn icon={Trash2}    title="Clear all"   onClick={() => setMonitored([])} disabled={monitored.length === 0} />
              </div>
            }>
              Monitored Items ({monitored.length})
            </SectionLabel>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {monitored.length === 0 ? (
                <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>Browse the tree above and click + to add items</div>
              ) : (
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead><tr><th>Node</th><th style={{ textAlign: 'right' }}>Value</th><th>Status</th><th>Time</th><th style={{ width: 28 }}></th></tr></thead>
                  <tbody>
                    {monitored.map(m => (
                      <tr key={m.nodeId}>
                        <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{m.displayName || m.nodeId}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace', color: 'var(--accent)', fontWeight: 600 }}>{fmtVal(m.value)}</td>
                        <td style={{ color: m.statusCode === 'Good' ? '#22c55e' : 'var(--text-muted)' }}>{m.statusCode || '—'}</td>
                        <td style={{ color: 'var(--text-disabled)' }}>{fmtTime(m.timestamp)}</td>
                        <td><IconBtn icon={Trash2} onClick={() => setMonitored(prev => prev.filter(x => x.nodeId !== m.nodeId))} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── MQTT tab ─────────────────────────────────────────────────────────────────

function MqttTab() {
  const [host, setHost]         = useState('host.docker.internal');
  const [port, setPort]         = useState('1883');
  const [clientId, setClientId] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [sessionId, setSessionId]   = useState(null);
  const [error, setError]           = useState(null);
  const [messages, setMessages]     = useState([]);
  const [filter, setFilter]         = useState('');
  const [topicCount, setTopicCount] = useState(0);
  const [pubTopic, setPubTopic]     = useState('');
  const [pubPayload, setPubPayload] = useState('');
  const [pubQos, setPubQos]         = useState('0');
  const [pubRetain, setPubRetain]   = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [pubResult, setPubResult]   = useState(null); // { ok, msg }
  const pollRef = useRef(null);

  const connected = !!sessionId;

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      const r = await connectMqtt({ host: host.trim(), port, clientId, username, password });
      if (r.success) { setSessionId(r.sessionId); setMessages([]); }
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setConnecting(false);
  };

  const disconnect = async () => {
    clearInterval(pollRef.current);
    if (sessionId) { try { await disconnectMqtt({ sessionId }); } catch {} }
    setSessionId(null); setMessages([]);
  };

  const poll = useCallback(async () => {
    if (!sessionId) return;
    try {
      const r = await mqttMessages({ sessionId, filter, limit: 100 });
      if (r.success) { setMessages(r.messages); setTopicCount(r.topicCount); }
    } catch {}
  }, [sessionId, filter]);

  const publish = async () => {
    if (!sessionId || !pubTopic.trim()) return;
    setPublishing(true); setPubResult(null);
    try {
      const r = await publishMqtt({ sessionId, topic: pubTopic.trim(), payload: pubPayload, qos: parseInt(pubQos), retain: pubRetain });
      setPubResult({ ok: r.success, msg: r.success ? 'Published' : (r.error || 'Failed') });
    } catch (e) { setPubResult({ ok: false, msg: e.message }); }
    setPublishing(false);
    setTimeout(() => setPubResult(null), 3000);
  };

  useEffect(() => {
    if (!connected) return;
    poll();
    pollRef.current = setInterval(poll, 1500);
    return () => clearInterval(pollRef.current);
  }, [connected, poll]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Connection row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Broker Host / IP" value={host}     onChange={e => setHost(e.target.value)}     disabled={connected} />
        <input className="input" style={{ width: 72 }}  placeholder="Port"             value={port}     onChange={e => setPort(e.target.value)}     disabled={connected} />
        <input className="input" style={{ width: 130 }} placeholder="Client ID (opt)"  value={clientId} onChange={e => setClientId(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 100 }} placeholder="Username"         value={username} onChange={e => setUsername(e.target.value)} disabled={connected} autoComplete="off" />
        <input className="input" style={{ width: 100 }} placeholder="Password" type="password" value={password} onChange={e => setPassword(e.target.value)} disabled={connected} autoComplete="off" />
        <button
          className={`btn ${connected ? 'btn-secondary' : 'btn-primary'}`}
          style={{ flexShrink: 0 }}
          onClick={connected ? disconnect : connect}
          disabled={connecting || (!connected && !host.trim())}
        >
          {connected ? 'Disconnect' : 'Connect'}
        </button>
        <StatusDot connected={connected} connecting={connecting} />
        {connected && <span style={{ fontSize: 11, color: '#22c55e' }}>Connected · {topicCount} topics seen</span>}
      </div>

      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {!connected ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-disabled)', fontSize: 13 }}>
          Enter broker details and click Connect — subscribes to # (all topics)
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {/* Publish panel */}
          <div style={{ borderBottom: '1px solid var(--border)', flexShrink: 0 }}>
            <SectionLabel>Publish</SectionLabel>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', flexWrap: 'wrap' }}>
              <input className="input" style={{ width: 200 }} placeholder="Topic" value={pubTopic} onChange={e => setPubTopic(e.target.value)} />
              <input className="input" style={{ flex: 1, minWidth: 120 }} placeholder="Payload" value={pubPayload} onChange={e => setPubPayload(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && publish()} />
              <select className="input" style={{ width: 80 }} value={pubQos} onChange={e => setPubQos(e.target.value)}>
                <option value="0">QoS 0</option>
                <option value="1">QoS 1</option>
                <option value="2">QoS 2</option>
              </select>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer', flexShrink: 0 }}>
                <input type="checkbox" checked={pubRetain} onChange={e => setPubRetain(e.target.checked)} style={{ cursor: 'pointer' }} />
                Retain
              </label>
              <button className="btn btn-primary" onClick={publish} disabled={publishing || !pubTopic.trim()} style={{ flexShrink: 0 }}>
                {publishing ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> : 'Publish'}
              </button>
              {pubResult && (
                <span style={{ fontSize: 11, color: pubResult.ok ? '#22c55e' : '#e55353', flexShrink: 0 }}>
                  {pubResult.ok ? <CheckCircle size={12} style={{ display: 'inline', marginRight: 3 }} /> : <XCircle size={12} style={{ display: 'inline', marginRight: 3 }} />}
                  {pubResult.msg}
                </span>
              )}
            </div>
          </div>

          {/* Messages */}
          <SectionLabel right={
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                className="input"
                style={{ width: 180, height: 24, fontSize: 11 }}
                placeholder="Filter by topic…"
                value={filter}
                onChange={e => setFilter(e.target.value)}
              />
              <IconBtn icon={Trash2} title="Clear messages" onClick={() => setMessages([])} />
            </div>
          }>
            Messages ({messages.length})
          </SectionLabel>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {messages.length === 0 ? (
              <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>Waiting for messages…</div>
            ) : (
              <table className="data-table" style={{ fontSize: 11 }}>
                <thead><tr><th>Topic</th><th>Payload</th><th>Timestamp</th></tr></thead>
                <tbody>
                  {messages.map((m, i) => (
                    <tr key={i}>
                      <td style={{ fontFamily: 'monospace', color: 'var(--accent)' }}>{m.topic}</td>
                      <td style={{ fontFamily: 'monospace', maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.payload}</td>
                      <td style={{ color: 'var(--text-disabled)', whiteSpace: 'nowrap' }}>{fmtTime(m.timestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Modbus TCP tab ───────────────────────────────────────────────────────────

const FC_LABELS = { 1: 'FC01 — Read Coils', 2: 'FC02 — Read Discrete Inputs', 3: 'FC03 — Read Holding Registers', 4: 'FC04 — Read Input Registers' };

function ModbusTab() {
  const [host, setHost]     = useState('host.docker.internal');
  const [port, setPort]     = useState('502');
  const [unitId, setUnitId] = useState('1');
  const [connecting, setConnecting] = useState(false);
  const [sessionId, setSessionId]   = useState(null);
  const [error, setError]           = useState(null);
  const [fc, setFc]         = useState('3');
  const [address, setAddr]  = useState('0');
  const [count, setCount]   = useState('10');
  const [values, setValues] = useState([]);
  const [reading, setReading]   = useState(false);
  const [polling, setPolling]   = useState(false);
  const pollRef = useRef(null);

  const connected = !!sessionId;

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      const r = await connectModbus({ host: host.trim(), port, unitId });
      if (r.success) setSessionId(r.sessionId);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setConnecting(false);
  };

  const disconnect = async () => {
    clearInterval(pollRef.current);
    if (sessionId) { try { await disconnectModbus({ sessionId }); } catch {} }
    setSessionId(null); setValues([]); setPolling(false);
  };

  const read = useCallback(async () => {
    if (!sessionId) return;
    setReading(true);
    try {
      const r = await readModbus({ sessionId, fc: parseInt(fc), address: parseInt(address), count: parseInt(count) });
      if (r.success) setValues(r.values);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setReading(false);
  }, [sessionId, fc, address, count]);

  useEffect(() => {
    if (polling && connected) {
      read();
      pollRef.current = setInterval(read, 2000);
      return () => clearInterval(pollRef.current);
    }
    clearInterval(pollRef.current);
  }, [polling, connected, read]);

  const isBool = fc === '1' || fc === '2';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Connection row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Host / IP"  value={host}   onChange={e => setHost(e.target.value)}   disabled={connected} />
        <input className="input" style={{ width: 72 }}  placeholder="Port"       value={port}   onChange={e => setPort(e.target.value)}   disabled={connected} />
        <input className="input" style={{ width: 72 }}  placeholder="Unit ID"    value={unitId} onChange={e => setUnitId(e.target.value)} disabled={connected} />
        <button
          className={`btn ${connected ? 'btn-secondary' : 'btn-primary'}`}
          style={{ flexShrink: 0 }}
          onClick={connected ? disconnect : connect}
          disabled={connecting || (!connected && !host.trim())}
        >
          {connected ? 'Disconnect' : 'Connect'}
        </button>
        <StatusDot connected={connected} connecting={connecting} />
        {connected && <span style={{ fontSize: 11, color: '#22c55e' }}>Connected</span>}
      </div>

      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {!connected ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-disabled)', fontSize: 13 }}>
          Enter device details and click Connect
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {/* Read controls */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
            <select className="input" style={{ width: 220 }} value={fc} onChange={e => setFc(e.target.value)}>
              {Object.entries(FC_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <input className="input" style={{ width: 90 }} placeholder="Start addr" value={address} onChange={e => setAddr(e.target.value)} />
            <input className="input" style={{ width: 72 }} placeholder="Count"      value={count}   onChange={e => setCount(e.target.value)} />
            <button className="btn btn-primary" onClick={read} disabled={reading}>
              {reading ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> : 'Read'}
            </button>
            <button
              className={`btn ${polling ? 'btn-secondary' : 'btn-ghost'}`}
              onClick={() => setPolling(p => !p)}
              style={{ fontSize: 12 }}
            >
              {polling ? '⏸ Pause 2s' : '▶ Auto 2s'}
            </button>
          </div>

          <SectionLabel>Register Values ({values.length})</SectionLabel>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {values.length === 0 ? (
              <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>Click Read to fetch register values</div>
            ) : (
              <table className="data-table" style={{ fontSize: 11 }}>
                <thead>
                  <tr>
                    <th>Address</th>
                    <th>Register</th>
                    <th style={{ textAlign: 'right' }}>Value</th>
                    {!isBool && <th style={{ textAlign: 'right' }}>Hex</th>}
                    <th>Timestamp</th>
                  </tr>
                </thead>
                <tbody>
                  {values.map(v => (
                    <tr key={v.address}>
                      <td style={{ color: 'var(--text-muted)' }}>{v.address}</td>
                      <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{fc === '3' || fc === '4' ? `4${String(v.address + 1).padStart(4, '0')}` : `${fc === '1' ? '0' : '1'}${String(v.address + 1).padStart(4, '0')}`}</td>
                      <td style={{ textAlign: 'right', fontFamily: 'monospace', fontWeight: 600, color: 'var(--accent)' }}>
                        {isBool ? (v.value ? 'ON' : 'OFF') : v.value}
                      </td>
                      {!isBool && <td style={{ textAlign: 'right', fontFamily: 'monospace', color: 'var(--text-muted)' }}>0x{v.value.toString(16).toUpperCase().padStart(4, '0')}</td>}
                      <td style={{ color: 'var(--text-disabled)' }}>{fmtTime(v.timestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── EtherNet/IP tab ─────────────────────────────────────────────────────────

function EnipTab() {
  const [host, setHost]         = useState('host.docker.internal');
  const [port, setPort]         = useState('44818');
  const [slot, setSlot]         = useState('0');
  const [connecting, setConnecting] = useState(false);
  const [sessionId, setSessionId]   = useState(null);
  const [error, setError]           = useState(null);
  const [tags, setTags]             = useState([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [tagFilter, setTagFilter]   = useState('');
  const [monitored, setMonitored]   = useState([]);
  const [polling, setPolling]       = useState(false);
  const pollRef = useRef(null);

  const connected = !!sessionId;

  const loadTags = async (sid) => {
    setLoadingTags(true);
    try {
      const r = await enipTags({ sessionId: sid });
      if (r.success) setTags(r.tags);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setLoadingTags(false);
  };

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      const r = await connectEnip({ host: host.trim(), port, slot });
      if (r.success) { setSessionId(r.sessionId); loadTags(r.sessionId); }
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setConnecting(false);
  };

  const disconnect = async () => {
    clearInterval(pollRef.current);
    if (sessionId) { try { await disconnectEnip({ sessionId }); } catch {} }
    setSessionId(null); setTags([]); setMonitored([]); setPolling(false);
  };

  const addMonitor = (tag) => {
    if (!monitored.find(m => m.name === tag.name))
      setMonitored(prev => [...prev, { name: tag.name, type: tag.type, value: null, timestamp: null }]);
  };

  const refreshValues = useCallback(async () => {
    if (!sessionId || monitored.length === 0) return;
    try {
      const r = await readEnip({ sessionId, tagNames: monitored.map(m => m.name) });
      if (r.success)
        setMonitored(prev => prev.map(m => {
          const v = r.values.find(x => x.name === m.name);
          return v ? { ...m, value: v.value, type: v.type || m.type, timestamp: v.timestamp } : m;
        }));
    } catch {}
  }, [sessionId, monitored]);

  useEffect(() => {
    if (polling && sessionId && monitored.length > 0) {
      pollRef.current = setInterval(refreshValues, 2000);
      return () => clearInterval(pollRef.current);
    }
    clearInterval(pollRef.current);
  }, [polling, sessionId, monitored.length, refreshValues]);

  const filteredTags = tags.filter(t => !tagFilter || t.name.toLowerCase().includes(tagFilter.toLowerCase()));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Host / IP"  value={host} onChange={e => setHost(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 72 }}  placeholder="Port"       value={port} onChange={e => setPort(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 60 }}  placeholder="Slot"       value={slot} onChange={e => setSlot(e.target.value)} disabled={connected} />
        <button className={`btn ${connected ? 'btn-secondary' : 'btn-primary'}`} style={{ flexShrink: 0 }} onClick={connected ? disconnect : connect} disabled={connecting || (!connected && !host.trim())}>
          {connected ? 'Disconnect' : 'Connect'}
        </button>
        <StatusDot connected={connected} connecting={connecting} />
        {connected && <span style={{ fontSize: 11, color: '#22c55e' }}>Connected · {tags.length} tags</span>}
      </div>
      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {!connected ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-disabled)', fontSize: 13 }}>
          Enter PLC details and click Connect — tag list loads automatically
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <SectionLabel right={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input className="input" style={{ width: 160, height: 24, fontSize: 11 }} placeholder="Filter tags…" value={tagFilter} onChange={e => setTagFilter(e.target.value)} />
                <IconBtn icon={RefreshCw} title="Reload tags" onClick={() => loadTags(sessionId)} disabled={loadingTags} />
              </div>
            }>
              Tags {loadingTags ? '(loading…)' : `(${filteredTags.length})`}
            </SectionLabel>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {filteredTags.length === 0 ? (
                <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>
                  {loadingTags ? 'Loading tags from controller…' : 'No tags found'}
                </div>
              ) : (
                <table className="data-table" style={{ fontSize: 12 }}>
                  <thead><tr><th>Tag Name</th><th>Type</th><th style={{ width: 32 }}></th></tr></thead>
                  <tbody>
                    {filteredTags.map(t => (
                      <tr key={t.name}>
                        <td style={{ fontFamily: 'monospace' }}>{t.name}</td>
                        <td style={{ color: 'var(--text-muted)' }}>{t.type || '—'}</td>
                        <td>
                          <button title="Add to monitored items" onClick={() => addMonitor(t)}
                            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', color: 'var(--accent)' }}>
                            <Plus size={12} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
          <div style={{ height: 220, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--border)' }}>
            <SectionLabel right={
              <div style={{ display: 'flex', gap: 4 }}>
                <IconBtn icon={RefreshCw} title="Refresh values" onClick={refreshValues} disabled={monitored.length === 0} />
                <button className={`btn ${polling ? 'btn-secondary' : 'btn-ghost'}`} onClick={() => setPolling(p => !p)} disabled={monitored.length === 0} style={{ fontSize: 11, padding: '2px 8px' }}>
                  {polling ? '⏸ Pause' : '▶ Auto 2s'}
                </button>
                <IconBtn icon={Trash2} title="Clear all" onClick={() => { setMonitored([]); setPolling(false); }} />
              </div>
            }>
              Monitored Items ({monitored.length})
            </SectionLabel>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {monitored.length === 0 ? (
                <div style={{ padding: '12px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>Click + on a tag above to monitor its value</div>
              ) : (
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead><tr><th>Tag</th><th style={{ textAlign: 'right' }}>Value</th><th>Type</th><th>Timestamp</th><th style={{ width: 28 }}></th></tr></thead>
                  <tbody>
                    {monitored.map(m => (
                      <tr key={m.name}>
                        <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{m.name}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace', color: 'var(--accent)', fontWeight: 600 }}>{fmtVal(m.value)}</td>
                        <td style={{ color: 'var(--text-muted)' }}>{m.type || '—'}</td>
                        <td style={{ color: 'var(--text-disabled)' }}>{fmtTime(m.timestamp)}</td>
                        <td><IconBtn icon={Trash2} onClick={() => setMonitored(prev => prev.filter(x => x.name !== m.name))} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── PROFINET / S7 tab ────────────────────────────────────────────────────────

function ProfinetTab() {
  const [host, setHost]       = useState('host.docker.internal');
  const [port, setPort]       = useState('102');
  const [rack, setRack]       = useState('0');
  const [slot, setSlot]       = useState('1');
  const [connecting, setConnecting] = useState(false);
  const [sessionId, setSessionId]   = useState(null);
  const [error, setError]           = useState(null);
  const [varInput, setVarInput]     = useState('');
  const [watchList, setWatchList]   = useState([]);
  const [reading, setReading]       = useState(false);
  const [polling, setPolling]       = useState(false);
  const pollRef = useRef(null);

  const connected = !!sessionId;

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      const r = await connectS7({ host: host.trim(), port, rack, slot });
      if (r.success) setSessionId(r.sessionId);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setConnecting(false);
  };

  const disconnect = async () => {
    clearInterval(pollRef.current);
    if (sessionId) { try { await disconnectS7({ sessionId }); } catch {} }
    setSessionId(null); setWatchList([]); setPolling(false);
  };

  const addVariable = () => {
    const v = varInput.trim();
    if (!v || watchList.find(w => w.variable === v)) return;
    setWatchList(prev => [...prev, { variable: v, value: null, timestamp: null }]);
    setVarInput('');
  };

  const read = useCallback(async () => {
    if (!sessionId || watchList.length === 0) return;
    setReading(true);
    try {
      const r = await readS7({ sessionId, variables: watchList.map(w => w.variable) });
      if (r.success)
        setWatchList(prev => prev.map(w => {
          const found = r.values.find(v => v.variable === w.variable);
          return found ? { ...w, value: found.value, timestamp: found.timestamp } : w;
        }));
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setReading(false);
  }, [sessionId, watchList]);

  useEffect(() => {
    if (polling && connected) {
      read();
      pollRef.current = setInterval(read, 2000);
      return () => clearInterval(pollRef.current);
    }
    clearInterval(pollRef.current);
  }, [polling, connected, read]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Host / IP" value={host} onChange={e => setHost(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 72 }} placeholder="Port" value={port} onChange={e => setPort(e.target.value)} disabled={connected} />
        <label style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
          Rack <input className="input" style={{ width: 44 }} value={rack} onChange={e => setRack(e.target.value)} disabled={connected} />
        </label>
        <label style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
          Slot <input className="input" style={{ width: 44 }} value={slot} onChange={e => setSlot(e.target.value)} disabled={connected} />
        </label>
        <button className={`btn ${connected ? 'btn-secondary' : 'btn-primary'}`} style={{ flexShrink: 0 }} onClick={connected ? disconnect : connect} disabled={connecting || (!connected && !host.trim())}>
          {connected ? 'Disconnect' : 'Connect'}
        </button>
        <StatusDot connected={connected} connecting={connecting} />
        {connected && <span style={{ fontSize: 11, color: '#22c55e' }}>Connected</span>}
      </div>
      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {!connected ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, color: 'var(--text-disabled)', fontSize: 13 }}>
          <span>Enter S7 device details and click Connect</span>
          <span style={{ fontSize: 11 }}>S7-300/400: Rack 0 Slot 2 · S7-1200/1500: Rack 0 Slot 1</span>
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
            <input className="input" style={{ flex: 1 }}
              placeholder="Variable address — e.g. DB1,REAL0 · DB2,INT4 · M0.0 · Q0.0 · I0.0"
              value={varInput} onChange={e => setVarInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && addVariable()} />
            <button className="btn btn-primary" onClick={addVariable} disabled={!varInput.trim()}>Add</button>
            <button className="btn btn-primary" onClick={read} disabled={reading || watchList.length === 0}>
              {reading ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> : 'Read'}
            </button>
            <button className={`btn ${polling ? 'btn-secondary' : 'btn-ghost'}`} onClick={() => setPolling(p => !p)} style={{ fontSize: 12 }}>
              {polling ? '⏸ Pause 2s' : '▶ Auto 2s'}
            </button>
          </div>
          <SectionLabel right={<IconBtn icon={Trash2} title="Clear all" onClick={() => { setWatchList([]); setPolling(false); }} />}>
            Watch List ({watchList.length})
          </SectionLabel>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {watchList.length === 0 ? (
              <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>Add a variable address above and click Read</div>
            ) : (
              <table className="data-table" style={{ fontSize: 11 }}>
                <thead><tr><th>Variable</th><th style={{ textAlign: 'right' }}>Value</th><th>Timestamp</th><th style={{ width: 28 }}></th></tr></thead>
                <tbody>
                  {watchList.map(w => (
                    <tr key={w.variable}>
                      <td style={{ fontFamily: 'monospace' }}>{w.variable}</td>
                      <td style={{ textAlign: 'right', fontFamily: 'monospace', color: 'var(--accent)', fontWeight: 600 }}>{fmtVal(w.value)}</td>
                      <td style={{ color: 'var(--text-disabled)' }}>{fmtTime(w.timestamp)}</td>
                      <td><IconBtn icon={Trash2} onClick={() => setWatchList(prev => prev.filter(x => x.variable !== w.variable))} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── SNMP tab ─────────────────────────────────────────────────────────────────

const SNMP_TYPES = ['OctetString', 'Integer', 'Gauge', 'Counter', 'TimeTicks', 'IpAddress'];

function SnmpTab() {
  const [host, setHost]         = useState('host.docker.internal');
  const [port, setPort]         = useState('161');
  const [community, setCommunity] = useState('public');
  const [version, setVersion]   = useState('2c');
  const [oid, setOid]           = useState('1.3.6.1.2.1.1');
  const [loading, setLoading]   = useState(false);
  const [results, setResults]   = useState([]);
  const [error, setError]       = useState(null);
  const [setOidVal, setSetOidVal]   = useState('');
  const [setValStr, setSetValStr]   = useState('');
  const [setType, setSetType]       = useState('OctetString');
  const [setting, setSetting]       = useState(false);
  const [setResult, setSetResult]   = useState(null);

  const walk = async () => {
    setLoading(true); setError(null); setResults([]);
    try {
      const r = await snmpWalk({ host: host.trim(), port, community, version, oid });
      if (r.success) setResults(r.results);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setLoading(false);
  };

  const get = async () => {
    setLoading(true); setError(null); setResults([]);
    try {
      const r = await snmpGet({ host: host.trim(), port, community, version, oids: [oid] });
      if (r.success) setResults(r.results);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setLoading(false);
  };

  const doSet = async () => {
    setSetting(true); setSetResult(null);
    try {
      const r = await snmpSet({ host: host.trim(), port, community, version, oid: setOidVal, value: setValStr, type: setType });
      setSetResult({ ok: r.success, msg: r.success ? 'Set successful' : (r.error || 'Failed') });
    } catch (e) { setSetResult({ ok: false, msg: e.message }); }
    setSetting(false);
    setTimeout(() => setSetResult(null), 3000);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Query row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Host / IP"   value={host}      onChange={e => setHost(e.target.value)} />
        <input className="input" style={{ width: 66 }}  placeholder="Port"        value={port}      onChange={e => setPort(e.target.value)} />
        <input className="input" style={{ width: 100 }} placeholder="Community"   value={community} onChange={e => setCommunity(e.target.value)} />
        <select className="input" style={{ width: 86 }} value={version} onChange={e => setVersion(e.target.value)}>
          <option value="1">SNMPv1</option>
          <option value="2c">SNMPv2c</option>
        </select>
        <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="OID  e.g. 1.3.6.1.2.1.1"
          value={oid} onChange={e => setOid(e.target.value)} onKeyDown={e => e.key === 'Enter' && walk()} />
        <button className="btn btn-primary" onClick={walk} disabled={loading || !host.trim()}>
          {loading ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> : 'Walk'}
        </button>
        <button className="btn btn-ghost" onClick={get} disabled={loading || !host.trim()}>Get</button>
      </div>
      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {/* Set row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', flexShrink: 0 }}>Set:</span>
        <input className="input" style={{ width: 200 }} placeholder="OID" value={setOidVal} onChange={e => setSetOidVal(e.target.value)} />
        <input className="input" style={{ flex: 1, minWidth: 100 }} placeholder="Value" value={setValStr} onChange={e => setSetValStr(e.target.value)} />
        <select className="input" style={{ width: 120 }} value={setType} onChange={e => setSetType(e.target.value)}>
          {SNMP_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <button className="btn btn-primary" onClick={doSet} disabled={setting || !setOidVal.trim() || !host.trim()}>
          {setting ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> : 'Set'}
        </button>
        {setResult && (
          <span style={{ fontSize: 11, color: setResult.ok ? '#22c55e' : '#e55353', flexShrink: 0 }}>
            {setResult.ok ? <CheckCircle size={12} style={{ display: 'inline', marginRight: 3 }} /> : <XCircle size={12} style={{ display: 'inline', marginRight: 3 }} />}
            {setResult.msg}
          </span>
        )}
      </div>
      <SectionLabel right={results.length > 0 && <IconBtn icon={Trash2} title="Clear results" onClick={() => setResults([])} />}>
        Results ({results.length})
      </SectionLabel>
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {results.length === 0 ? (
          <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>
            Enter a host and OID, then click Walk or Get
          </div>
        ) : (
          <table className="data-table" style={{ fontSize: 11 }}>
            <thead><tr><th>OID</th><th>Type</th><th>Value</th></tr></thead>
            <tbody>
              {results.map((r, i) => (
                <tr key={i}>
                  <td style={{ fontFamily: 'monospace', fontSize: 10, color: 'var(--accent)' }}>{r.oid}</td>
                  <td style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{r.type}</td>
                  <td style={{ fontFamily: 'monospace', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ─── IEC 61850 tab ────────────────────────────────────────────────────────────

function Iec61850Tree({ sessionId, onAddWatch }) {
  const [nodes, setNodes] = useState([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!sessionId) return;
    setLoading(true);
    browseIec61850({ sessionId, path: '' })
      .then(r => { if (r.success) setNodes(r.nodes.map(n => ({ ...n, expanded: false, children: null }))); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [sessionId]);

  const updateAt = (tree, [idx, ...rest], updater) =>
    tree.map((n, i) => i !== idx ? n : rest.length ? { ...n, children: updateAt(n.children || [], rest, updater) } : updater(n));

  const toggle = async (pathArr, node) => {
    if (!node.hasChildren) return;
    if (node.expanded) {
      setNodes(prev => updateAt(prev, pathArr, n => ({ ...n, expanded: false })));
      return;
    }
    setNodes(prev => updateAt(prev, pathArr, n => ({ ...n, _loading: true })));
    try {
      const r = await browseIec61850({ sessionId, path: node.path });
      const children = r.success ? r.nodes.map(n => ({ ...n, expanded: false, children: null })) : [];
      setNodes(prev => updateAt(prev, pathArr, n => ({ ...n, expanded: true, children, _loading: false })));
    } catch {
      setNodes(prev => updateAt(prev, pathArr, n => ({ ...n, _loading: false })));
    }
  };

  const TYPE_COLOR = { LD: '#6366f1', LN: '#8b5cf6', DO: 'var(--accent)' };

  const renderNodes = (nodeList, pathArr = []) => nodeList.map((node, i) => {
    const myPath = [...pathArr, i];
    const depth = pathArr.length;
    return (
      <div key={node.path || i}>
        <div
          style={{ display: 'flex', alignItems: 'center', padding: `3px 12px 3px ${12 + depth * 16}px`, gap: 4, cursor: node.hasChildren ? 'pointer' : 'default' }}
          onClick={() => toggle(myPath, node)}
        >
          <span style={{ width: 14, flexShrink: 0, display: 'flex', alignItems: 'center', color: 'var(--text-muted)' }}>
            {node.hasChildren
              ? (node.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />)
              : <span style={{ width: 12 }} />}
          </span>
          {node._loading
            ? <Loader size={11} style={{ animation: 'spin 1s linear infinite', color: 'var(--text-muted)', flexShrink: 0 }} />
            : <Circle size={8} fill={node.isReadable ? TYPE_COLOR[node.type] || 'var(--accent)' : 'transparent'} style={{ color: 'var(--border)', flexShrink: 0 }} />}
          <span style={{ fontSize: 12, color: 'var(--text-primary)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {node.name}
          </span>
          <span style={{ fontSize: 10, color: TYPE_COLOR[node.type] || 'var(--text-disabled)', marginRight: 4, flexShrink: 0 }}>{node.type}</span>
          {node.isReadable && (
            <button title="Add to watch list" onClick={e => { e.stopPropagation(); onAddWatch(node); }}
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', color: 'var(--accent)' }}>
              <Plus size={12} />
            </button>
          )}
        </div>
        {node.expanded && node.children && renderNodes(node.children, myPath)}
      </div>
    );
  });

  if (loading) return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 12, gap: 6 }}>
      <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> Loading logical devices…
    </div>
  );

  return (
    <div style={{ flex: 1, overflowY: 'auto', fontSize: 12 }}>
      {nodes.length === 0
        ? <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>No logical devices found</div>
        : renderNodes(nodes)}
    </div>
  );
}

function Iec61850Tab() {
  const [host, setHost]             = useState('host.docker.internal');
  const [port, setPort]             = useState('102');
  const [connecting, setConnecting] = useState(false);
  const [sessionId, setSessionId]   = useState(null);
  const [error, setError]           = useState(null);
  const [watchList, setWatchList]   = useState([]);
  const [polling, setPolling]       = useState(false);
  const pollRef = useRef(null);

  const connected = !!sessionId;

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      const r = await connectIec61850({ host: host.trim(), port });
      if (r.success) setSessionId(r.sessionId);
      else setError(r.error);
    } catch (e) { setError(e.message); }
    setConnecting(false);
  };

  const disconnect = async () => {
    clearInterval(pollRef.current);
    if (sessionId) { try { await disconnectIec61850({ sessionId }); } catch {} }
    setSessionId(null); setWatchList([]); setPolling(false);
  };

  const addToWatch = (node) => {
    const ref = node.path;
    setWatchList(prev => prev.find(w => w.ref === ref)
      ? prev
      : [...prev, { ref, name: node.name, value: null, timestamp: null }]);
  };

  const readAll = useCallback(async () => {
    if (!sessionId || watchList.length === 0) return;
    try {
      const r = await readIec61850({ sessionId, references: watchList.map(w => w.ref) });
      if (r.success) {
        setWatchList(prev => prev.map(w => {
          const found = r.values.find(v => v.reference === w.ref);
          return found ? { ...w, value: found.error ? `Error: ${found.error}` : found.value, timestamp: found.timestamp } : w;
        }));
      } else setError(r.error);
    } catch (e) { setError(e.message); }
  }, [sessionId, watchList]);

  useEffect(() => {
    if (polling && connected) {
      readAll();
      pollRef.current = setInterval(readAll, 2000);
      return () => clearInterval(pollRef.current);
    }
    clearInterval(pollRef.current);
  }, [polling, connected, readAll]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 180 }} placeholder="Host / IP" value={host} onChange={e => setHost(e.target.value)} disabled={connected} />
        <input className="input" style={{ width: 72 }} placeholder="Port" value={port} onChange={e => setPort(e.target.value)} disabled={connected} />
        <button className={`btn ${connected ? 'btn-secondary' : 'btn-primary'}`} style={{ flexShrink: 0 }} onClick={connected ? disconnect : connect} disabled={connecting || (!connected && !host.trim())}>
          {connected ? 'Disconnect' : 'Connect'}
        </button>
        <StatusDot connected={connected} connecting={connecting} />
        {connected && <span style={{ fontSize: 11, color: '#22c55e' }}>Connected</span>}
      </div>
      <DockerHint host={host} />
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {!connected ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, color: 'var(--text-disabled)', fontSize: 13 }}>
          <span>Enter IEC 61850 MMS server details and click Connect</span>
          <span style={{ fontSize: 11 }}>Default MMS port: 102 · Requires a Node.js IEC 61850 binding installed on the server</span>
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <SectionLabel>Data Model Browser <span style={{ fontSize: 10, color: 'var(--text-disabled)', fontWeight: 400 }}>· Click ● on a data object to add it to the watch list</span></SectionLabel>
            <Iec61850Tree sessionId={sessionId} onAddWatch={addToWatch} />
          </div>
          <div style={{ height: 220, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--border)' }}>
            <SectionLabel right={
              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                <button className="btn btn-ghost" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => setPolling(p => !p)}>
                  {polling ? '⏸ Pause' : '▶ Auto 2s'}
                </button>
                <IconBtn icon={RefreshCw} title="Read now" onClick={readAll} disabled={watchList.length === 0} />
                <IconBtn icon={Trash2} title="Clear all" onClick={() => { setWatchList([]); setPolling(false); }} />
              </div>
            }>
              Watch List ({watchList.length})
            </SectionLabel>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {watchList.length === 0 ? (
                <div style={{ padding: '16px 14px', color: 'var(--text-disabled)', fontSize: 12 }}>Browse the data model above and click ● to add items</div>
              ) : (
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead><tr><th>Reference</th><th style={{ textAlign: 'right' }}>Value</th><th>Timestamp</th><th style={{ width: 28 }}></th></tr></thead>
                  <tbody>
                    {watchList.map(w => (
                      <tr key={w.ref}>
                        <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{w.ref}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace', color: 'var(--accent)', fontWeight: 600 }}>{fmtVal(w.value)}</td>
                        <td style={{ color: 'var(--text-disabled)' }}>{fmtTime(w.timestamp)}</td>
                        <td><IconBtn icon={Trash2} onClick={() => setWatchList(prev => prev.filter(x => x.ref !== w.ref))} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Simulation panels ────────────────────────────────────────────────────────

const MODBUS_REGISTER_TYPES = ['HR', 'IR', 'CO', 'DI'];
const MODBUS_TYPE_LABEL = { HR: 'Holding Reg', IR: 'Input Reg', CO: 'Coil', DI: 'Discrete In' };
const OPC_DATA_TYPES = ['Double', 'Float', 'Int32', 'Int16', 'UInt32', 'UInt16', 'Boolean', 'String'];

// ── Signal generator ──────────────────────────────────────────────────────────

function useSignalGen(onValueChange) {
  const timers = useRef(new Map());
  const [activeIds, setActiveIds] = useState(new Set());

  const stop = useCallback((id) => {
    const t = timers.current.get(id);
    if (t != null) { clearInterval(t); timers.current.delete(id); }
    setActiveIds(prev => { const s = new Set(prev); s.delete(id); return s; });
  }, []);

  const start = useCallback((id, cfg) => {
    const existing = timers.current.get(id);
    if (existing != null) clearInterval(existing);
    let cur = cfg.ramp.from;
    let dir = 1;
    const tick = () => {
      let next;
      if (cfg.mode === 'random') {
        const f = Math.pow(10, cfg.random.decimals);
        next = Math.round((cfg.random.min + Math.random() * (cfg.random.max - cfg.random.min)) * f) / f;
      } else {
        next = cur + cfg.ramp.step * dir;
        if (dir > 0 && next >= cfg.ramp.to) {
          next = cfg.ramp.to;
          if (cfg.ramp.loop) dir = -1; else { stop(id); return; }
        } else if (dir < 0 && next <= cfg.ramp.from) {
          next = cfg.ramp.from; dir = 1;
        }
        cur = next;
      }
      onValueChange(id, String(next));
    };
    const t = setInterval(tick, cfg.intervalMs);
    timers.current.set(id, t);
    setActiveIds(prev => new Set([...prev, id]));
  }, [onValueChange, stop]);

  const stopAll = useCallback(() => {
    timers.current.forEach(t => clearInterval(t));
    timers.current.clear();
    setActiveIds(new Set());
  }, []);

  return { start, stop, stopAll, activeIds };
}

function SignalGenDialog({ currentValue, onStart, onClose }) {
  const [mode, setMode]         = useState('random');
  const [from, setFrom]         = useState(String(parseFloat(currentValue) || 0));
  const [to, setTo]             = useState('100');
  const [step, setStep]         = useState('1');
  const [loop, setLoop]         = useState(true);
  const [min, setMin]           = useState('0');
  const [max, setMax]           = useState('100');
  const [decimals, setDecimals] = useState('2');
  const [ms, setMs]             = useState('500');

  const handleStart = () => {
    onStart({
      mode,
      ramp:   { from: parseFloat(from)||0, to: parseFloat(to)||100, step: parseFloat(step)||1, loop },
      random: { min: parseFloat(min)||0, max: parseFloat(max)||100, decimals: parseInt(decimals)||2 },
      intervalMs: parseInt(ms)||500,
    });
  };

  const Row = ({ label, children }) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 7 }}>
      <span style={{ width: 68, fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>{label}</span>
      {children}
    </div>
  );

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 2000, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onMouseDown={onClose}>
      <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '16px 20px 14px', width: 290, boxShadow: '0 12px 40px rgba(0,0,0,0.6)' }} onMouseDown={e => e.stopPropagation()}>
        <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 12 }}>Signal Generator</div>
        <div style={{ display: 'flex', gap: 3, background: 'var(--bg)', borderRadius: 6, padding: 2, marginBottom: 12 }}>
          {['random', 'ramp'].map(m => (
            <button key={m} onClick={() => setMode(m)} style={{
              flex: 1, fontSize: 11, padding: '3px 0', borderRadius: 4, border: 'none', cursor: 'pointer',
              background: mode === m ? 'var(--accent)' : 'transparent',
              color: mode === m ? 'white' : 'var(--text-muted)',
            }}>
              {m === 'random' ? 'Random' : 'Ramp'}
            </button>
          ))}
        </div>
        <Row label="Interval (ms)"><input className="input" style={{ width: '100%' }} value={ms} onChange={e => setMs(e.target.value)} /></Row>
        {mode === 'random' && <>
          <Row label="Min"><input className="input" style={{ width: '100%' }} value={min} onChange={e => setMin(e.target.value)} /></Row>
          <Row label="Max"><input className="input" style={{ width: '100%' }} value={max} onChange={e => setMax(e.target.value)} /></Row>
          <Row label="Decimals"><input className="input" style={{ width: 56 }} value={decimals} onChange={e => setDecimals(e.target.value)} /></Row>
        </>}
        {mode === 'ramp' && <>
          <Row label="From"><input className="input" style={{ width: '100%' }} value={from} onChange={e => setFrom(e.target.value)} /></Row>
          <Row label="To"><input className="input" style={{ width: '100%' }} value={to} onChange={e => setTo(e.target.value)} /></Row>
          <Row label="Step / tick"><input className="input" style={{ width: '100%' }} value={step} onChange={e => setStep(e.target.value)} /></Row>
          <Row label="">
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, cursor: 'pointer' }}>
              <input type="checkbox" checked={loop} onChange={e => setLoop(e.target.checked)} />
              Reverse at limits (ping-pong)
            </label>
          </Row>
        </>}
        <div style={{ display: 'flex', gap: 8, marginTop: 12, justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" style={{ fontSize: 11 }} onClick={handleStart}>Start</button>
        </div>
      </div>
    </div>
  );
}

function SimModbusPanel() {
  const [port, setPort]   = useState('5020');
  const [unitId, setUnitId] = useState('1');
  const [running, setRunning] = useState(false);
  const [simKey, setSimKey]   = useState(null);
  const [hint, setHint]       = useState(null);
  const [error, setError]     = useState(null);
  const [genDialog, setGenDialog] = useState(null);
  const [items, setItems] = useState([
    { id: 1, type: 'HR', addr: '0', name: 'Register 0', value: '0' },
    { id: 2, type: 'HR', addr: '1', name: 'Register 1', value: '0' },
  ]);
  const nextId   = useRef(3);
  const simKeyRef = useRef(null);
  useEffect(() => { simKeyRef.current = simKey; }, [simKey]);

  const onValueChange = useCallback((id, val) => {
    setItems(prev => {
      const next = prev.map(i => i.id === id ? { ...i, value: val } : i);
      if (simKeyRef.current)
        setSimModbus({ key: simKeyRef.current, items: next.map(i => ({ type: i.type, addr: i.addr, value: i.value })) }).catch(() => {});
      return next;
    });
  }, []);

  const { start: startGen, stop: stopGen, stopAll, activeIds: activeGens } = useSignalGen(onValueChange);

  const toPayload = () => items.map(i => ({ type: i.type, addr: i.addr, value: i.value }));

  const start = async () => {
    setError(null);
    try {
      const r = await startSimModbus({ port, unitId, items: toPayload() });
      if (r.success) { setRunning(true); setSimKey(r.key); setHint(r.hint || `localhost:${port}`); }
      else setError(r.error);
    } catch (e) { setError(e.message); }
  };

  const stop = async () => {
    stopAll();
    if (simKey) { try { await stopSimModbus({ key: simKey }); } catch {} }
    setRunning(false); setSimKey(null); setHint(null);
  };

  const sync = async () => {
    if (!simKey) return;
    try { await setSimModbus({ key: simKey, items: toPayload() }); }
    catch (e) { setError(e.message); }
  };

  const updateItem = (id, field, val) => setItems(prev => prev.map(i => i.id === id ? { ...i, [field]: val } : i));
  const removeItem = (id) => { stopGen(id); setItems(prev => prev.filter(i => i.id !== id)); };
  const addItem = () => setItems(prev => [...prev, { id: nextId.current++, type: 'HR', addr: String(prev.length), name: '', value: '0' }]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {genDialog && <SignalGenDialog currentValue={genDialog.value} onStart={cfg => { startGen(genDialog.id, cfg); setGenDialog(null); }} onClose={() => setGenDialog(null)} />}
      <SectionLabel right={
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Port</span>
          <input className="input" style={{ width: 60 }} value={port} onChange={e => setPort(e.target.value)} disabled={running} />
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Unit</span>
          <input className="input" style={{ width: 44 }} value={unitId} onChange={e => setUnitId(e.target.value)} disabled={running} />
          {running && <button className="btn btn-ghost" style={{ fontSize: 11, padding: '2px 8px' }} onClick={sync}>Apply</button>}
          <button className={`btn ${running ? 'btn-secondary' : 'btn-primary'}`} style={{ padding: '2px 10px', fontSize: 11 }} onClick={running ? stop : start}>
            {running ? 'Stop' : 'Start Server'}
          </button>
          <StatusDot connected={running} connecting={false} />
          {hint && <span style={{ fontSize: 11, color: '#22c55e', fontFamily: 'monospace' }} title="Connect to this address from the panel above">Connect to: {hint}</span>}
        </div>
      }>Modbus TCP Simulator</SectionLabel>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <div style={{ flex: 1, overflowY: 'auto' }}>
        <table className="data-table" style={{ fontSize: 11 }}>
          <thead><tr><th>Type</th><th>Address</th><th>Name</th><th>Value</th><th style={{ width: 28 }}></th><th style={{ width: 28 }}></th></tr></thead>
          <tbody>
            {items.map(item => {
              const genActive = activeGens.has(item.id);
              return (
                <tr key={item.id} style={{ background: genActive ? 'rgba(234,179,8,0.05)' : undefined }}>
                  <td style={{ padding: '2px 6px' }}>
                    <select className="input" style={{ fontSize: 11, width: '100%' }} value={item.type} onChange={e => updateItem(item.id, 'type', e.target.value)}>
                      {MODBUS_REGISTER_TYPES.map(t => <option key={t} value={t}>{MODBUS_TYPE_LABEL[t]}</option>)}
                    </select>
                  </td>
                  <td><input className="input" style={{ width: 56 }} value={item.addr} onChange={e => updateItem(item.id, 'addr', e.target.value)} /></td>
                  <td><input className="input" style={{ width: '100%' }} placeholder="Label" value={item.name} onChange={e => updateItem(item.id, 'name', e.target.value)} /></td>
                  <td><input className="input" style={{ width: 80, color: genActive ? '#eab308' : undefined }} value={item.value} onChange={e => { stopGen(item.id); updateItem(item.id, 'value', e.target.value); }} /></td>
                  <td>
                    <IconBtn icon={MoreHorizontal} title={genActive ? 'Reconfigure signal' : 'Signal generator'} style={{ color: genActive ? '#eab308' : undefined }}
                      onClick={() => { stopGen(item.id); setGenDialog({ id: item.id, value: item.value }); }} />
                  </td>
                  <td><IconBtn icon={Trash2} onClick={() => removeItem(item.id)} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div style={{ padding: '4px 14px' }}>
          <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={addItem}>
            <Plus size={12} style={{ display: 'inline', marginRight: 4 }} />Add Item
          </button>
        </div>
      </div>
    </div>
  );
}

function SimMqttPanel() {
  const [brokerUrl, setBrokerUrl] = useState('mqtt://host.docker.internal:1883');
  const [running, setRunning]     = useState(false);
  const [simKey, setSimKey]       = useState(null);
  const [error, setError]         = useState(null);
  const [genDialog, setGenDialog] = useState(null);
  const [jobs, setJobs] = useState([
    { id: 1, topic: 'sim/value1', payload: '0', intervalMs: '1000', qos: '0' },
  ]);
  const nextId   = useRef(2);
  const simKeyRef = useRef(null);
  useEffect(() => { simKeyRef.current = simKey; }, [simKey]);

  const onValueChange = useCallback((id, val) => {
    setJobs(prev => {
      const next = prev.map(j => j.id === id ? { ...j, payload: val } : j);
      if (simKeyRef.current) {
        const job = next.find(j => j.id === id);
        if (job) setSimMqtt({ key: simKeyRef.current, topic: job.topic, payload: val }).catch(() => {});
      }
      return next;
    });
  }, []);

  const { start: startGen, stop: stopGen, stopAll, activeIds: activeGens } = useSignalGen(onValueChange);

  const start = async () => {
    setError(null);
    try {
      const r = await startSimMqtt({
        brokerUrl,
        jobs: jobs.map(j => ({ topic: j.topic, payload: j.payload, intervalMs: parseInt(j.intervalMs), qos: parseInt(j.qos) })),
      });
      if (r.success) { setRunning(true); setSimKey(r.key); }
      else setError(r.error);
    } catch (e) { setError(e.message); }
  };

  const stop = async () => {
    stopAll();
    if (simKey) { try { await stopSimMqtt({ key: simKey }); } catch {} }
    setRunning(false); setSimKey(null);
  };

  const updateJob = (id, field, val) => setJobs(prev => prev.map(j => j.id === id ? { ...j, [field]: val } : j));
  const removeJob = (id) => { stopGen(id); setJobs(prev => prev.filter(j => j.id !== id)); };
  const addJob = () => setJobs(prev => [...prev, { id: nextId.current++, topic: 'sim/value', payload: '0', intervalMs: '1000', qos: '0' }]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {genDialog && <SignalGenDialog currentValue={genDialog.value} onStart={cfg => { startGen(genDialog.id, cfg); setGenDialog(null); }} onClose={() => setGenDialog(null)} />}
      <SectionLabel right={
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input className="input" style={{ width: 220 }} placeholder="mqtt://host:1883" value={brokerUrl} onChange={e => setBrokerUrl(e.target.value)} disabled={running} />
          <button className={`btn ${running ? 'btn-secondary' : 'btn-primary'}`} style={{ padding: '2px 10px', fontSize: 11 }} onClick={running ? stop : start}>
            {running ? 'Stop' : 'Start Publisher'}
          </button>
          <StatusDot connected={running} connecting={false} />
          {running && <span style={{ fontSize: 11, color: '#22c55e' }}>{jobs.length} job(s) running</span>}
        </div>
      }>MQTT Publisher Simulator</SectionLabel>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <div style={{ flex: 1, overflowY: 'auto' }}>
        <table className="data-table" style={{ fontSize: 11 }}>
          <thead><tr><th>Topic</th><th>Payload</th><th>Interval (ms)</th><th>QoS</th><th style={{ width: 28 }}></th><th style={{ width: 28 }}></th></tr></thead>
          <tbody>
            {jobs.map(job => {
              const genActive = activeGens.has(job.id);
              return (
                <tr key={job.id} style={{ background: genActive ? 'rgba(234,179,8,0.05)' : undefined }}>
                  <td><input className="input" style={{ width: '100%', fontFamily: 'monospace', fontSize: 10 }} value={job.topic} onChange={e => updateJob(job.id, 'topic', e.target.value)} disabled={running} /></td>
                  <td><input className="input" style={{ width: '100%', color: genActive ? '#eab308' : undefined }} value={job.payload} onChange={e => { stopGen(job.id); updateJob(job.id, 'payload', e.target.value); }} /></td>
                  <td><input className="input" style={{ width: 72 }} value={job.intervalMs} onChange={e => updateJob(job.id, 'intervalMs', e.target.value)} disabled={running} /></td>
                  <td>
                    <select className="input" style={{ width: 52 }} value={job.qos} onChange={e => updateJob(job.id, 'qos', e.target.value)} disabled={running}>
                      <option value="0">0</option><option value="1">1</option><option value="2">2</option>
                    </select>
                  </td>
                  <td>
                    <IconBtn icon={MoreHorizontal} title={genActive ? 'Reconfigure signal' : 'Signal generator'} style={{ color: genActive ? '#eab308' : undefined }}
                      onClick={() => { stopGen(job.id); setGenDialog({ id: job.id, value: job.payload }); }} />
                  </td>
                  <td><IconBtn icon={Trash2} onClick={() => removeJob(job.id)} disabled={running} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div style={{ padding: '4px 14px' }}>
          <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={addJob} disabled={running}>
            <Plus size={12} style={{ display: 'inline', marginRight: 4 }} />Add Job
          </button>
        </div>
      </div>
    </div>
  );
}

function SimOpcPanel() {
  const [port, setPort]         = useState('4841');
  const [running, setRunning]   = useState(false);
  const [simKey, setSimKey]     = useState(null);
  const [endpoint, setEndpoint] = useState('');
  const [error, setError]       = useState(null);
  const [genDialog, setGenDialog] = useState(null);
  const [vars, setVars] = useState([
    { id: 1, nodeId: 'Temperature', name: 'Temperature', dataType: 'Double', value: '25.0', updateMs: '0' },
    { id: 2, nodeId: 'Pressure',    name: 'Pressure',    dataType: 'Double', value: '1.013', updateMs: '0' },
  ]);
  const nextId    = useRef(3);
  const simKeyRef = useRef(null);
  const varsRef   = useRef(vars);
  useEffect(() => { simKeyRef.current = simKey; }, [simKey]);
  useEffect(() => { varsRef.current = vars; }, [vars]);

  const onValueChange = useCallback((id, val) => {
    setVars(prev => {
      const next = prev.map(v => v.id === id ? { ...v, value: val } : v);
      if (simKeyRef.current) {
        const v = next.find(x => x.id === id);
        if (v) setSimOpcua({ key: simKeyRef.current, nodeId: v.nodeId, value: Number(val) || 0 }).catch(() => {});
      }
      return next;
    });
  }, []);

  const { start: startGen, stop: stopGen, stopAll, activeIds: activeGens } = useSignalGen(onValueChange);

  const start = async () => {
    setError(null);
    try {
      const r = await startSimOpcua({
        port,
        variables: vars.map(v => ({ nodeId: v.nodeId, name: v.name, dataType: v.dataType, value: Number(v.value) || 0, updateMs: parseInt(v.updateMs) || 0 })),
      });
      if (r.success) { setRunning(true); setSimKey(r.key); setEndpoint(r.endpoint || ''); }
      else setError(r.error);
    } catch (e) { setError(e.message); }
  };

  const stop = async () => {
    stopAll();
    if (simKey) { try { await stopSimOpcua({ key: simKey }); } catch {} }
    setRunning(false); setSimKey(null); setEndpoint('');
  };

  const updateVar = (id, field, val) => {
    setVars(prev => {
      const next = prev.map(v => v.id === id ? { ...v, [field]: val } : v);
      if (field === 'value' && simKeyRef.current) {
        const v = next.find(x => x.id === id);
        if (v) setSimOpcua({ key: simKeyRef.current, nodeId: v.nodeId, value: Number(val) || 0 }).catch(() => {});
      }
      return next;
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {genDialog && <SignalGenDialog currentValue={genDialog.value} onStart={cfg => { startGen(genDialog.id, cfg); setGenDialog(null); }} onClose={() => setGenDialog(null)} />}
      <SectionLabel right={
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Port</span>
          <input className="input" style={{ width: 60 }} value={port} onChange={e => setPort(e.target.value)} disabled={running} />
          <button className={`btn ${running ? 'btn-secondary' : 'btn-primary'}`} style={{ padding: '2px 10px', fontSize: 11 }} onClick={running ? stop : start}>
            {running ? 'Stop' : 'Start Server'}
          </button>
          <StatusDot connected={running} connecting={false} />
          {endpoint && <span style={{ fontSize: 10, fontFamily: 'monospace', color: '#22c55e' }}>{endpoint}</span>}
        </div>
      }>OPC UA Simulator</SectionLabel>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <div style={{ flex: 1, overflowY: 'auto' }}>
        <table className="data-table" style={{ fontSize: 11 }}>
          <thead><tr><th>NodeId (s=…)</th><th>Name</th><th>Type</th><th>Value</th><th>Update (ms)</th><th style={{ width: 28 }}></th><th style={{ width: 28 }}></th></tr></thead>
          <tbody>
            {vars.map(v => {
              const genActive = activeGens.has(v.id);
              return (
                <tr key={v.id} style={{ background: genActive ? 'rgba(234,179,8,0.05)' : undefined }}>
                  <td><input className="input" style={{ width: '100%', fontFamily: 'monospace', fontSize: 10 }} value={v.nodeId} onChange={e => updateVar(v.id, 'nodeId', e.target.value)} disabled={running} /></td>
                  <td><input className="input" style={{ width: '100%' }} value={v.name} onChange={e => updateVar(v.id, 'name', e.target.value)} disabled={running} /></td>
                  <td>
                    <select className="input" style={{ fontSize: 11, width: '100%' }} value={v.dataType} onChange={e => updateVar(v.id, 'dataType', e.target.value)} disabled={running}>
                      {OPC_DATA_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </td>
                  <td><input className="input" style={{ width: 80, color: genActive ? '#eab308' : undefined }} value={v.value} onChange={e => { stopGen(v.id); updateVar(v.id, 'value', e.target.value); }} /></td>
                  <td><input className="input" style={{ width: 70 }} placeholder="0 = off" value={v.updateMs} onChange={e => updateVar(v.id, 'updateMs', e.target.value)} disabled={running} /></td>
                  <td>
                    <IconBtn icon={MoreHorizontal} title={genActive ? 'Reconfigure signal' : 'Signal generator'} style={{ color: genActive ? '#eab308' : undefined }}
                      onClick={() => { stopGen(v.id); setGenDialog({ id: v.id, value: v.value }); }} />
                  </td>
                  <td><IconBtn icon={Trash2} onClick={() => { stopGen(v.id); setVars(prev => prev.filter(x => x.id !== v.id)); }} disabled={running} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div style={{ padding: '4px 14px' }}>
          <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={() => setVars(prev => [...prev, { id: nextId.current++, nodeId: `Var${nextId.current}`, name: `Variable ${nextId.current}`, dataType: 'Double', value: '0', updateMs: '0' }])} disabled={running}>
            <Plus size={12} style={{ display: 'inline', marginRight: 4 }} />Add Variable
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── IEC 61850 MMS Simulator ──────────────────────────────────────────────────

const IEC_DATA_TYPES = ['float', 'integer', 'unsigned', 'boolean', 'visiblestring'];

function SimIec61850Panel() {
  const [port, setPort]     = useState('102');
  const [running, setRunning] = useState(false);
  const [simKey, setSimKey] = useState(null);
  const [hint, setHint]     = useState(null);
  const [error, setError]   = useState(null);
  const [genDialog, setGenDialog] = useState(null);
  const [objects, setObjects] = useState([
    { id: 1, path: 'TEMPLATE/MMXU1.PhV.phsA.cVal.mag.f', dataType: 'float', value: '220.0' },
    { id: 2, path: 'TEMPLATE/MMXU1.PhV.phsB.cVal.mag.f', dataType: 'float', value: '220.0' },
    { id: 3, path: 'TEMPLATE/MMXU1.PhV.phsC.cVal.mag.f', dataType: 'float', value: '220.0' },
    { id: 4, path: 'TEMPLATE/MMXU1.A.phsA.cVal.mag.f',   dataType: 'float', value: '5.0'   },
  ]);

  const nextId = useRef(5);
  const simKeyRef = useRef(null);
  useEffect(() => { simKeyRef.current = simKey; }, [simKey]);

  const onValueChange = useCallback((id, val) => {
    setObjects(prev => {
      const next = prev.map(o => o.id === id ? { ...o, value: val } : o);
      if (simKeyRef.current) {
        const obj = next.find(o => o.id === id);
        if (obj) setSimIec61850({ key: simKeyRef.current, path: obj.path, value: val }).catch(() => {});
      }
      return next;
    });
  }, []);

  const { start: startGen, stop: stopGen, stopAll, activeIds: activeGens } = useSignalGen(onValueChange);

  const start = async () => {
    setError(null);
    try {
      const r = await startSimIec61850({
        port: parseInt(port),
        objects: objects.map(o => ({ path: o.path, dataType: o.dataType, value: o.value })),
      });
      if (r.success) { setRunning(true); setSimKey(r.key); setHint(r.hint); }
      else setError(r.error);
    } catch (e) { setError(e.message); }
  };

  const stop = async () => {
    stopAll();
    if (simKey) { try { await stopSimIec61850({ key: simKey }); } catch {} }
    setRunning(false); setSimKey(null); setHint(null);
  };

  const updateObj = (id, field, val) => setObjects(prev => prev.map(o => o.id === id ? { ...o, [field]: val } : o));
  const removeObj = (id) => { stopGen(id); setObjects(prev => prev.filter(o => o.id !== id)); };
  const addObj    = () => setObjects(prev => [...prev, {
    id: nextId.current++,
    path: `TEMPLATE/LLN0.Health.stVal`,
    dataType: 'integer',
    value: '1',
  }]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {genDialog && <SignalGenDialog currentValue={genDialog.value} onStart={cfg => { startGen(genDialog.id, cfg); setGenDialog(null); }} onClose={() => setGenDialog(null)} />}
      <SectionLabel right={
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Port</span>
          <input className="input" style={{ width: 70 }} value={port} onChange={e => setPort(e.target.value)} disabled={running} />
          <button className={`btn ${running ? 'btn-secondary' : 'btn-primary'}`} style={{ padding: '2px 10px', fontSize: 11 }} onClick={running ? stop : start}>
            {running ? 'Stop' : 'Start Server'}
          </button>
          <StatusDot connected={running} connecting={false} />
          {hint && <span style={{ fontSize: 11, color: '#22c55e' }}>Connect to: {hint}</span>}
        </div>
      }>IEC 61850 MMS Simulator</SectionLabel>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <div style={{ flex: 1, overflowY: 'auto' }}>
        <table className="data-table" style={{ fontSize: 11 }}>
          <thead><tr><th>Object Path (LD/LN.DO.DA)</th><th>Type</th><th>Value</th><th style={{ width: 28 }}></th><th style={{ width: 28 }}></th></tr></thead>
          <tbody>
            {objects.map(obj => {
              const genActive = activeGens.has(obj.id);
              return (
                <tr key={obj.id} style={{ background: genActive ? 'rgba(234,179,8,0.05)' : undefined }}>
                  <td><input className="input" style={{ width: '100%', fontFamily: 'monospace', fontSize: 10 }} value={obj.path} onChange={e => updateObj(obj.id, 'path', e.target.value)} disabled={running} /></td>
                  <td>
                    <select className="input" style={{ width: 110 }} value={obj.dataType} onChange={e => updateObj(obj.id, 'dataType', e.target.value)} disabled={running}>
                      {IEC_DATA_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </td>
                  <td><input className="input" style={{ width: '100%', color: genActive ? '#eab308' : undefined }} value={obj.value} onChange={e => { stopGen(obj.id); updateObj(obj.id, 'value', e.target.value); if (simKey) setSimIec61850({ key: simKey, path: obj.path, value: e.target.value }).catch(() => {}); }} /></td>
                  <td>
                    <IconBtn icon={MoreHorizontal} title={genActive ? 'Reconfigure signal' : 'Signal generator'} style={{ color: genActive ? '#eab308' : undefined }}
                      onClick={() => { stopGen(obj.id); setGenDialog({ id: obj.id, value: obj.value }); }} />
                  </td>
                  <td><IconBtn icon={Trash2} onClick={() => removeObj(obj.id)} disabled={running} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div style={{ padding: '4px 14px' }}>
          <button className="btn btn-ghost" style={{ fontSize: 11 }} onClick={addObj} disabled={running}>
            <Plus size={12} style={{ display: 'inline', marginRight: 4 }} />Add Object
          </button>
        </div>
      </div>
    </div>
  );
}

const SIM_UNAVAILABLE_REASON = {
  'EtherNet/IP':  'No open-source Node.js CIP server exists. The ethernet-ip package is client-only.',
  'PROFINET / S7': 'PROFINET requires a licensed stack. S7 (nodes7) is also client-only.',
  'SNMP':         'net-snmp agent support is available. SNMP simulation coming soon.',
};

function SimPlaceholderPanel({ protocol }) {
  const reason = SIM_UNAVAILABLE_REASON[protocol] || `${protocol} simulation is not yet implemented.`;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <SectionLabel>{protocol} Simulator</SectionLabel>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 24 }}>
        <span style={{ fontSize: 13, color: 'var(--text-disabled)' }}>{protocol} simulation not available</span>
        <span style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'center', maxWidth: 400 }}>{reason}</span>
      </div>
    </div>
  );
}

function OpcTabSplit()      { return <SplitPane top={<OpcTab />}      bottom={<SimOpcPanel />}                                   />; }
function MqttTabSplit()     { return <SplitPane top={<MqttTab />}     bottom={<SimMqttPanel />}                                  />; }
function ModbusTabSplit()   { return <SplitPane top={<ModbusTab />}   bottom={<SimModbusPanel />}                               />; }
function EnipTabSplit()     { return <SplitPane top={<EnipTab />}     bottom={<SimPlaceholderPanel protocol="EtherNet/IP" />}   />; }
function ProfinetTabSplit() { return <SplitPane top={<ProfinetTab />} bottom={<SimPlaceholderPanel protocol="PROFINET / S7" />} />; }
function SnmpTabSplit()     { return <SplitPane top={<SnmpTab />}     bottom={<SimPlaceholderPanel protocol="SNMP" />}          />; }
function Iec61850TabSplit() { return <SplitPane top={<Iec61850Tab />} bottom={<SimIec61850Panel />}                             />; }

// ─── Main view ────────────────────────────────────────────────────────────────

const TABS = [
  { id: 'opc',      label: 'OPC UA',      component: OpcTabSplit      },
  { id: 'mqtt',     label: 'MQTT',         component: MqttTabSplit     },
  { id: 'modbus',   label: 'Modbus TCP',   component: ModbusTabSplit   },
  { id: 'enip',     label: 'EtherNet/IP',  component: EnipTabSplit     },
  { id: 'profinet', label: 'PROFINET',     component: ProfinetTabSplit },
  { id: 'snmp',     label: 'SNMP',         component: SnmpTabSplit     },
  { id: 'iec61850', label: 'IEC 61850',    component: Iec61850TabSplit },
];

export default function CommTestView() {
  const [activeTab, setActiveTab] = useState('opc');
  const ActiveComponent = TABS.find(t => t.id === activeTab)?.component;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="flex items-center flex-shrink-0" style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)' }}>
        {TABS.map(t => (
          <button key={t.id} className={`tab-item ${activeTab === t.id ? 'active' : ''}`} onClick={() => setActiveTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {ActiveComponent && <ActiveComponent />}
      </div>
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}
