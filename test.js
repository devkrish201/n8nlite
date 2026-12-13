// Self-check: engine + HTTP + webhook. Run: node test.js
const assert = require('assert');
const { executeWorkflow, createServer } = require('./server');

async function main() {
  // IF true branch -> Code doubles the amount
  const wf = {
    nodes: [
      { id: '1', name: 'Manual', type: 'manualTrigger', parameters: {} },
      { id: '2', name: 'Check', type: 'if', parameters: { condition: '$json.amount > 100' } },
      { id: '3', name: 'Big', type: 'code', parameters: { code: 'return $input.map(i=>({json:{...i.json, tier:"big"}}))' } },
      { id: '4', name: 'Small', type: 'set', parameters: { assignments: [{ key: 'tier', value: 'small' }, { key: 'label', value: '= $json.name + "!"' }] } },
    ],
    connections: { Manual: { main: [[{ node: 'Check' }]] }, Check: { main: [[{ node: 'Big' }], [{ node: 'Small' }]] } },
  };
  let r = await executeWorkflow(wf, [{ json: { amount: 250, name: 'order' } }]);
  assert.equal(r.Big[0].json.tier, 'big'); assert.equal(r.Small, undefined);
  r = await executeWorkflow(wf, [{ json: { amount: 5, name: 'order' } }]);
  assert.equal(r.Small[0].json.tier, 'small'); assert.equal(r.Small[0].json.label, 'order!'); assert.equal(r.Big, undefined);
  console.log('engine IF/Set/Code: OK');

  // HTTP API + webhook end-to-end on an ephemeral port
  const srv = createServer(); await new Promise(r2 => srv.listen(0, r2));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const j = async (m, p, b) => { const res = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { s: res.status, b: await res.json() }; };

    // HTTP Request node against our own /healthz
    const httpWf = {
      nodes: [
        { id: '1', name: 'Manual', type: 'manualTrigger', parameters: {} },
        { id: '2', name: 'Ping', type: 'httpRequest', parameters: { method: 'GET', url: base + '/healthz' } },
      ],
      connections: { Manual: { main: [[{ node: 'Ping' }]] } },
    };
    r = await executeWorkflow(httpWf);
    assert.equal(r.Ping[0].json.__statusCode, 200); assert.equal(r.Ping[0].json.ok, true);
    console.log('engine HTTP Request: OK');

    const created = await j('POST', '/api/workflows', { name: 'Hook test', active: true, nodes: [{ id: '1', name: 'Hook', type: 'webhookTrigger', parameters: { path: 'myhook' } }, { id: '2', name: 'Echo', type: 'set', parameters: { assignments: [{ key: 'seen', value: '{{ $json.msg }}' }] } }], connections: { Hook: { main: [[{ node: 'Echo' }]] } } });
    assert.equal(created.s, 201);
    const hook = await j('POST', '/webhook/myhook', { msg: 'hello-lite' });
    assert.equal(hook.s, 200); assert.equal(hook.b.results.Echo[0].json.seen, 'hello-lite');
    const manual = await j('POST', `/api/workflows/${created.b.id}/execute`, { data: { msg: 'manual-run' } });
    assert.equal(manual.b.results.Echo[0].json.seen, 'manual-run'); // manual run starts at first trigger, webhook node passes items through
    const list = await j('GET', '/api/workflows'); assert.ok(list.b.length >= 1);
    const execs = await j('GET', '/api/executions?limit=5'); assert.ok(execs.b.length >= 2);
    console.log('HTTP API + webhook: OK');
    console.log('ALL TESTS PASSED');
  } finally { srv.close(); }
}
main().catch(e => { console.error('TEST FAILED:', e); process.exit(1); });
