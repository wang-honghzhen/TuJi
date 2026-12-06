import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyCanvas, emptyGraph, bootstrap, validateStructure } from '../src/v3/storage';
import { flattenNestedDocuments } from '../src/v3/documentTrees';
import {
  canvasObjects,
  observe,
  trimSeen,
  recordCanvasChanges,
  canvasNotice,
} from '../src/ai/server/canvasFreshness';
import { readCanvas } from '../src/ai/server/canvasTools';
import { prepareEdit, staleInline } from '../src/ai/server/canvasEdit';
import { normalizedGraph, planMutation, memberIds } from '../src/ai/server/graph';
import { writeReceiptEntry } from '../src/ai/server/writeReceipts';
import { planReview, decideReview, registerReview, settleReviewLayout } from '../src/ai/server/changeReview';
import { Repository, hash } from '../src/ai/server/repository';
import { Runtime } from '../src/ai/server/runtime';
import { planRelationshipLayout } from '../src/ai/server/layoutService';
import { SessionService } from '../src/ai/server/sessions';
import { Application } from '../src/ai/server/application';
import { toolDefinitions } from '../src/ai/server/tools';
import { importDocumentPackage } from '../src/ai/server/documentPackages';
import {
  emptyGraphReferences,
  rebindCanvasReferences,
  translateGraphPayload,
} from '../src/ai/server/graphReferences';

const A = 'canvas-A',
  B = 'canvas-B',
  N = 'node-alpha',
  M = 'node-beta',
  D = 'document-main',
  S = 'subgraph-child',
  E = 'edge-link';
const date = '2025-01-01T00:00:00.000Z',
  pos = { x: 40, y: 40, source: 'auto' };
const node = (id: string, content = 'abc') => ({ nodeId: id, name: id, content });
const doc = (id: string, kind = 'document', nodes: string[] = [], dirs: string[] = []) => ({
  documentId: id,
  kind,
  name: id,
  mode: 'explore',
  childDocumentIds: dirs,
  childNodeIds: nodes,
  placements: Object.fromEntries([...nodes, ...dirs].map((id) => [id, { ...pos }])),
  rev: 1,
  metadata: { version: '3.0', createdAt: date, updatedAt: date, description: '' },
});
const view = (id: string, ids: string[] = []) => ({
  ...emptyCanvas(id, id),
  childIds: ids,
  placements: Object.fromEntries(ids.map((id) => [id, { ...pos }])),
});
const base = () =>
  normalizedGraph({ ...emptyGraph(), nodes: { [N]: node(N), [M]: node(M) }, canvases: [view(A, [N, M]), view(B)] });
const shared = () =>
  normalizedGraph({
    ...emptyGraph(),
    nodes: { [N]: node(N), [M]: node(M) },
    documents: { [D]: doc(D, 'document', [N]) },
    canvases: [view(A, [D]), view(B, [D, M])],
    edges: [
      {
        edgeId: E,
        sourceNodeId: N,
        targetNodeId: M,
        edgeContent: 'dep',
        directed: true,
        relationKind: 'dependency',
      },
    ],
  });
const edit = (g, seen, ops) => prepareEdit(g, A, seen, ops, 1);
const read = async (g, seen, name, args) => {
  const r = await readCanvas(g, A, memberIds(g, A), name, args, 100000, true);
  for (const d of r.deliveries) observe(seen, d.item, 1, d.fields);
  return r.data;
};
const full = async (g, refs = [N]) => {
  const seen = {};
  await read(g, seen, 'graph_read', { refs });
  return seen;
};
const change = (g, id, content) => ({ ...g, nodes: { ...g.nodes, [id]: { ...g.nodes[id], content } } });
const rename = { op: 'updateNode', id: N, name: 'new name' };
const fails = (code: string) => (err) => err.code === code;
const minimalTask = () => ({
  id: 'task',
  sessionId: 'session',
  workspaceId: 'workspace',
  canvasId: A,
  instructionRevision: 1,
});
const oldFixture = () => ({
  ...emptyGraph(),
  documents: { [D]: doc(D, 'document', [], [S]), [S]: doc(S, 'document', [N]) },
  nodes: { [N]: node(N) },
  canvases: [
    { ...view(A, [D]), spatialLayerOffsets: { [N]: 1 } },
    view(B, [S]),
    { ...view('excluded-view', [D]), excludedDocumentIds: [S] },
  ],
});
const repoState = (g) => ({
  graph: g,
  graphRevision: 1,
  canvasGraphReferences: {},
  events: [],
  changes: [],
  tasks: [minimalTask()],
  workspaces: [],
  snapshots: [],
  sessions: [],
  toolCalls: [],
  lastSeq: 0,
});
const legacyCall = {
  id: 'old-call',
  taskId: 'paused',
  stepId: 'old-step',
  operationId: 'old-op',
  providerCallId: 'old-provider',
  status: 'prepared',
  name: 'graph_read',
  arguments: '{"refs":["n1"]}',
  argumentVersion: 2,
};
const withTemp = async (run) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tuji-migration-test-'));
  try {
    await run(dir);
  } finally {
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('tuji-migration-test-'))
      await rm(dir, { recursive: true, force: true });
  }
};

test('T1 stale rename returns bounded current content and advances only the workspace', async () => {
  const g = base(),
    seen = await full(g),
    old = structuredClone(seen);
  for (const content of ['different', 'x'.repeat(601)]) {
    const current = change(g, N, content);
    await assert.rejects(edit(current, old, [rename]), (err) => {
      assert.equal(err.code, 'STALE_TARGET');
      const copy = structuredClone(seen),
        result = staleInline(err, canvasObjects(current, A), copy, 2);
      assert.equal(!!result.inlineCurrent, content.length <= 600);
      assert.equal(copy[N].hash === old[N].hash, content.length > 600);
      return true;
    });
  }
});
test('T2 compacted failed edit retains stale refs and drops inline body', () => {
  const receipt = writeReceiptEntry(repoState(base()), {
    ...legacyCall,
    name: 'graph_edit',
    status: 'rejected',
    result: JSON.stringify({
      status: 'error',
      code: 'STALE_TARGET',
      details: { staleRefs: [{ refId: N, reason: 'updated' }] },
      inlineCurrent: [{ content: 'unique omitted text' }],
    }),
  });
  const value = JSON.parse(receipt.receipt);
  assert.equal(value.details.staleRefs[0].refId, N);
  assert.ok(!receipt.receipt.includes('unique omitted text'));
});
test('T3 same-step reads cannot authorize a write, ordered edits advance their baseline', async () => {
  const g = base(),
    seen = {},
    step = structuredClone(seen);
  await read(g, seen, 'graph_read', { refs: [N] });
  await assert.rejects(edit(g, step, [rename]), fails('READ_REQUIRED'));
  const first = await edit(g, seen, [rename]);
  const second = await edit(first.planned, first.seen, [{ op: 'updateNode', id: N, content: 'step two' }]);
  assert.equal(second.planned.nodes[N].content, 'step two');
});
test('T4 ABA and manual 2D placement do not make a read stale', async () => {
  const g = base(),
    changed = change(g, N, 'b'),
    restored = change(changed, N, 'abc'),
    seen = await full(g);
  const state = repoState(changed),
    w = { lastSeenGraphRev: 0, canvasSeen: seen };
  recordCanvasChanges(state, g, 'user');
  state.graphRevision++;
  state.graph = restored;
  recordCanvasChanges(state, changed, 'user');
  assert.equal(
    canvasNotice(state, minimalTask(), w, (x) => x),
    ''
  );
  const moved = structuredClone(restored);
  moved.canvases[0].placements[N].x += 150;
  state.graph = moved;
  state.graphRevision++;
  recordCanvasChanges(state, restored, 'user');
  assert.equal(state.canvasChangelog.length, 2);
  assert.equal((await edit(moved, seen, [rename])).planned.nodes[N].name, 'new name');
});
test('T5 shared document changes invalidate both canvases and external edges remain read-only', async () => {
  const g = shared(),
    seen = await full(g, [N, E]),
    updated = change(g, N, 'edited by B'),
    state = repoState(updated);
  recordCanvasChanges(state, g, 'user');
  assert.match(
    canvasNotice(state, minimalTask(), { lastSeenGraphRev: 0, canvasSeen: seen }, (x) => x),
    /此前读过/
  );
  await assert.rejects(edit(updated, seen, [rename]), fails('STALE_TARGET'));
  const rows = await read(g, {}, 'graph_relations', { refs: [N] });
  assert.equal(rows.edges[0].external, true);
  await assert.rejects(edit(g, seen, [{ op: 'deleteEdge', id: E }]), fails('OUT_OF_SCOPE'));
  await assert.rejects(edit(g, seen, [{ op: 'move', ids: [N] }]), fails('SHARED_DOCUMENT_BOUNDARY'));
});
function reviewState(plan) {
  const state = repoState(plan.planned),
    task = state.tasks[0],
    call = { ...legacyCall, id: 'review-call', name: 'graph_edit' };
  settleReviewLayout(plan.reviewUnits, plan.planned);
  const change = {
    id: 'change',
    operationId: 'op',
    taskId: task.id,
    stepId: 'step',
    workspaceId: task.workspaceId,
    commands: plan.commands,
    patches: [],
    review: { canvasId: A, revision: 0, units: plan.reviewUnits, policy: 'group' },
    status: 'committed',
    createdAt: date,
    affectedRefs: [N],
    affectedCanvasIds: [A],
  };
  state.changes.push(change);
  registerReview(state, task, change, call);
  return { state, change };
}
function revert(state, change) {
  const r = planReview(state, A, [], 'revert', [change.review.groupId]);
  assert.deepEqual(r.preview.conflicts, []);
  decideReview(state, r.preview, r.graph);
  return state.graph;
}
test('T6 grouped review rollback always notifies, including an ABA-equivalent result', async () => {
  const g = base(),
    seen = await full(g),
    p = await edit(g, seen, [rename]),
    { state, change } = reviewState(p);
  const restored = revert(state, change);
  assert.equal(restored.nodes[N].name, g.nodes[N].name);
  recordCanvasChanges(state, p.planned, 'review_revert');
  assert.match(
    canvasNotice(state, minimalTask(), { lastSeenGraphRev: 0, canvasSeen: seen }, (x) => x),
    /用户回退/
  );
});
test('T7 patch after a snippet keeps the entry partial and requires unique matches', async () => {
  const g = base(),
    seen = {};
  await read(g, seen, 'graph_search', { query: 'b', in: 'content' });
  const p = await edit(g, seen, [{ op: 'patchText', id: N, oldText: 'b', newText: 'xy' }]);
  assert.equal(p.seen[N].fullBody, false);
  for (const op of [
    { op: 'deleteNode', id: N },
    { op: 'updateNode', id: N, content: 'z' },
  ])
    await assert.rejects(edit(p.planned, p.seen, [op]), fails('READ_REQUIRED'));
  const repeats = change(g, N, 'aaa');
  await assert.rejects(
    edit(repeats, await full(repeats), [{ op: 'patchText', id: N, oldText: 'aa', newText: 'b' }]),
    fails('TEXT_MATCH_CONFLICT')
  );
});
test('T8 batch replacement changes unseen hits without giving them write authority', async () => {
  const g = base(),
    seen = await full(g),
    op = { op: 'batchReplace', find: '(b)', replace: '[$1]', regex: true };
  const p = await edit(g, seen, [op]);
  assert.equal(p.planned.nodes[M].content, 'a[b]c');
  assert.ok(!p.seen[M]);
  assert.notEqual(p.seen[N].hash, seen[N].hash);
  await assert.rejects(edit(change(g, N, 'b2'), seen, [op]), fails('STALE_TARGET'));
  assert.equal(g.nodes[M].content, 'abc');
});
test('T9 nested create resolves forward design references and review reverts the entire batch', async () => {
  const g = { ...emptyGraph(), canvases: [emptyCanvas(A, A, false, 'design')] };
  const p = await edit(g, {}, [
    {
      op: 'createDocument',
      tempId: 'root',
      name: 'D',
      children: [
        {
          op: 'createSubgraph',
          name: 'group',
          children: [
            {
              op: 'createNode',
              tempId: 'combo',
              name: 'C',
              design: { type: 'combination', memberIds: ['future'] },
            },
            { op: 'createNode', tempId: 'future', name: 'P', design: { type: 'proposal' } },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(p.planned.nodes[p.temporary.combo].design.memberIds, [p.temporary.future]);
  validateStructure(p.planned);
  const { state, change } = reviewState(p);
  assert.deepEqual(Object.keys(revert(state, change).nodes), []);
  await assert.rejects(
    edit(g, {}, [
      {
        op: 'createSubgraph',
        name: 'too many',
        children: Array.from({ length: 200 }, () => ({ op: 'createNode', name: 'child' })),
      },
    ]),
    /200/
  );
});
test('T10 retained entries detect stale objects after the 500-record journal rolls over', async () => {
  const g = base(),
    seen = await full(g),
    state = repoState(g);
  let prior = g;
  for (let i = 1; i <= 502; i++) {
    state.graph = change(prior, i === 1 ? N : M, String(i));
    state.graphRevision = i;
    recordCanvasChanges(state, prior, 'user');
    prior = state.graph;
  }
  assert.equal(state.canvasChangelog.length, 500);
  const compact = canvasNotice(
    state,
    minimalTask(),
    { canvasSeen: seen, lastSeenGraphRev: state.graphRevision },
    (x) => x,
    true
  );
  assert.ok(compact.includes(N) && compact.split('\n').length === 1);
  assert.match(
    canvasNotice(state, minimalTask(), { canvasSeen: seen, lastSeenGraphRev: 0 }, (x) => x),
    new RegExp(N)
  );
});
test('T11 all paths enforce the single document boundary', async () => {
  const g = normalizedGraph({
    ...emptyGraph(),
    documents: { [D]: doc(D), [S]: doc(S) },
    canvases: [{ ...view(A, [D, 'local']), directories: { local: { name: 'folder', childIds: [S] } } }],
  });
  const seen = await full(g, ['local', D, S]);
  for (const op of [
    { op: 'move', ids: [S], parentId: D },
    { op: 'toDocument', id: 'local' },
    { op: 'createDocument', name: 'inner', parentId: D },
    { op: 'createDocument', name: 'bad', children: [{ op: 'createDocument', name: 'inner' }] },
  ])
    await assert.rejects(edit(g, seen, [op]), /图文档不能嵌套/);
});
test('T12 exclusive conversion keeps identity and edges, shared conversion preserves the other canvas', async () => {
  const g = shared(),
    exclusive = normalizedGraph({ ...g, canvases: [g.canvases[0], view(B, [M])] });
  const p = await edit(exclusive, await full(exclusive, [D]), [{ op: 'toSubgraph', id: D }]);
  assert.equal(p.conversions[0].mode, 'in_place');
  assert.ok(p.planned.canvases[0].directories[D]);
  assert.ok(p.planned.edges.find((e) => e.edgeId === E));
  const r = reviewState(p);
  assert.equal(revert(r.state, r.change).documents[D].kind, 'document');
  const sharedCopy = await edit(g, await full(g, [D]), [{ op: 'toSubgraph', id: D }]);
  assert.equal(sharedCopy.conversions[0].mode, 'detach_copy');
  assert.notEqual(sharedCopy.conversions[0].newSubgraphRef, D);
  assert.ok(canvasObjects(sharedCopy.planned, B).has(N));
  assert.ok(!canvasObjects(sharedCopy.planned, A).has(N));
  const review = reviewState(sharedCopy),
    restored = revert(review.state, review.change);
  assert.ok(canvasObjects(restored, A).has(N) && canvasObjects(restored, B).has(N));
  assert.ok(!canvasObjects(restored, A).has(sharedCopy.conversions[0].newSubgraphRef));
  validateStructure(restored);
});
test('T13 legacy SQLite opens with a checked backup, retired calls are rejected and old packages import', () =>
  withTemp(async (dir) => {
    const db = path.join(dir, 'state.sqlite'),
      repo = new Repository(db),
      raw = oldFixture();
    repo.transaction((s) => {
      s.graph = raw;
      s.graphRevision = 1;
      s.tasks.push({
        ...minimalTask(),
        id: legacyCall.taskId,
        status: 'paused',
        fencingToken: 1,
        inputBindings: { targetIds: [], artifactIds: [] },
      });
      s.toolCalls.push(legacyCall);
    });
    repo.close();
    const reopened = new Repository(db),
      app = new Application(reopened, { artifactDirectory: dir });
    try {
      await app.ready();
      assert.equal(reopened.state.toolCalls[0].status, 'rejected');
      assert.match(reopened.state.toolCalls[0].result, /PROTOCOL_UPGRADED/);
      const graph = reopened.state.graph;
      validateStructure(graph);
      assert.ok(!('spatialLayerOffsets' in graph.canvases[0]));
      assert.ok(!graph.documents[D].childDocumentIds.includes(S));
      const files = await readdir(path.join(dir, 'migration'));
      const backup = JSON.parse(
        await readFile(
          path.join(
            dir,
            'migration',
            files.find((f) => f.startsWith('flatten-docs-'))
          ),
          'utf8'
        )
      );
      assert.equal(backup.checksum, hash({ graph: raw }));
      assert.ok(backup.graph.canvases[0].spatialLayerOffsets);
      const imported = importDocumentPackage(emptyGraph(), {
        format: 'qixue-document',
        version: 1,
        layoutVersion: graph.layoutVersion,
        exportedAt: date,
        rootDocumentId: D,
        documents: Object.values(raw.documents),
        nodes: Object.values(raw.nodes),
        edges: [],
      });
      assert.equal(imported.downgradedNestedCount, 1);
      validateStructure(imported.graph);
    } finally {
      await app.close();
      reopened.close();
    }
  }));
test('T15 raw browser migration retains nested nodes before the host normalizes the graph', () =>
  withTemp(async (dir) => {
    const raw = oldFixture(),
      entries = new Map<string, string>();
    for (const [id, record] of Object.entries(raw.documents))
      entries.set('qixue_documents_' + id, JSON.stringify(record));
    for (const [id, value] of [
      ['qixue_canvases', raw.canvases],
      ['qixue_nodes', raw.nodes],
      ['qixue_cross_edges', []],
    ])
      entries.set(id, JSON.stringify(value));
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        get length() {
          return entries.size;
        },
        key: (i: number) => [...entries.keys()][i],
        getItem: (key: string) => entries.get(key) ?? null,
      },
    });
    const graph = bootstrap('migration');
    assert.equal(graph.nodes[N].content, 'abc');
    assert.ok(graph.documents[D].childDocumentIds.includes(S));
    const repo = new Repository(':memory:'),
      app = new Application(repo, { artifactDirectory: dir });
    try {
      const result = await app.dispatch('graph.migrate', { graph });
      assert.equal(result.backup.checksum, hash({ graph }));
      assert.ok(repo.state.graph.nodes[N]);
      validateStructure(repo.state.graph);
    } finally {
      await app.close();
      repo.close();
      delete globalThis.localStorage;
    }
  }));
test('T16 descendant-only mounts, unparented ordinary documents and dissolve remap per canvas', async () => {
  const raw = oldFixture();
  raw.documents[S].kind = 'subgraph';
  raw.canvases = raw.canvases.slice(0, 2);
  const g = normalizedGraph(raw),
    before = await full(g, [D]);
  const detach = await edit(g, before, [{ op: 'toSubgraph', id: D }]);
  assert.equal(detach.conversions[0].mode, 'detach_copy');
  assert.ok(canvasObjects(detach.planned, B).has(S));
  const descendants = normalizedGraph({
    ...emptyGraph(),
    documents: {
      [D]: doc(D, 'subgraph', [], [S, 'other']),
      [S]: doc(S, 'subgraph'),
      other: doc('other', 'subgraph'),
    },
    canvases: [view(A, [S]), view(B, ['other'])],
  });
  assert.equal(flattenNestedDocuments(descendants).documents[D].kind, 'document');
  const legacy = shared();
  legacy.documents[D].kind = 'subgraph';
  assert.equal(flattenNestedDocuments(legacy).documents[D].kind, 'document');
  const source = shared(),
    r = planMutation(source, A, { type: 'deleteDocument', id: D, mode: 'promote' }),
    mapping = r.identityMapsByCanvas[B],
    state = repoState(r.state);
  const table = (state.canvasGraphReferences[B] = emptyGraphReferences());
  table.aliases = { n1: N, e1: E };
  rebindCanvasReferences(state, B, mapping, true);
  assert.equal(table.aliases.n1, mapping[N]);
  assert.equal(table.aliases.e1, mapping[E]);
  assert.ok(canvasObjects(r.state, A).has(N));
  assert.ok(
    r.state.edges.some((e) => e.edgeId === mapping[E] && e.sourceNodeId === mapping[N] && e.targetNodeId === M)
  );
  validateStructure(r.state);
});
test('T17 retired spatial delta in a pending review cannot prevent text rollback', async () => {
  const g = base(),
    p = await edit(g, await full(g), [rename]),
    { state, change } = reviewState(p);
  change.review.units[0].deltas.push({
    collection: 'canvases',
    id: A,
    path: ['spatialLayerOffsets', N],
    before: 0,
    after: 1,
    layout: true,
  });
  assert.equal(revert(state, change).nodes[N].name, g.nodes[N].name);
});
test('T18 missing middle range blocks deletion and over-capacity eviction keeps stale entries', async () => {
  const g = change(base(), N, '0123456789'),
    seen = {};
  const range = (start, end) => read(g, seen, 'graph_read', { refs: [N], fields: ['name', 'content'], start, end });
  await range(0, 3);
  await range(6, 10);
  await assert.rejects(edit(g, seen, [{ op: 'deleteNode', id: N }]), fails('READ_REQUIRED'));
  await range(3, 6);
  assert.equal(seen[N].fullBody, true);
  assert.ok(!(await edit(g, seen, [{ op: 'deleteNode', id: N }])).planned.nodes[N]);
  const next = change(g, N, 'z'),
    objects = new Map(canvasObjects(next, A));
  for (let i = 0; i < 2001; i++) {
    const x = { ...objects.get(M), id: 'new_' + i };
    objects.set(x.id, x);
    observe(seen, x, 200 + i);
  }
  trimSeen(seen, objects);
  assert.equal(Object.keys(seen).length, 2000);
  assert.ok(seen[N]);
  await assert.rejects(edit(next, seen, [{ op: 'batchReplace', find: 'z', replace: 'a' }]), fails('STALE_TARGET'));
});
test('tool surface, alias fields, paging, regex search, relations and directed path', async () => {
  assert.deepEqual(
    toolDefinitions({ graph: true, write: true })
      .filter((t) => t.name.startsWith('graph_'))
      .map((t) => t.name),
    ['graph_list', 'graph_read', 'graph_search', 'graph_relations', 'graph_analyze', 'graph_edit']
  );
  assert.ok(!toolDefinitions({ graph: true, write: true, temporary: true }).some((t) => t.name === 'graph_edit'));
  const g = base();
  g.edges = [
    {
      edgeId: E,
      sourceNodeId: N,
      targetNodeId: M,
      edgeContent: 'uses',
      directed: true,
      relationKind: 'dependency',
    },
  ];
  const find = await read(g, {}, 'graph_search', { query: '^a.c$', regex: true, in: 'content' });
  assert.equal(find.total, 2);
  const dir = await read(g, {}, 'graph_list', { limit: 1 });
  assert.equal(dir.total, 2);
  assert.ok(dir.hasMore);
  assert.equal(
    (await read(g, {}, 'graph_analyze', { check: 'shortest_path', sourceId: N, targetId: M })).distance,
    1
  );
  const encoded = translateGraphPayload(
    { wrapIds: [N], under: D, pathSegments: [N], sourceId: N, targetId: M },
    (ref) => 'ref-' + ref
  );
  assert.equal(encoded.under, 'ref-' + D);
  assert.equal(encoded.targetId, 'ref-' + M);
  assert.deepEqual(encoded.pathSegments, [N]);
});

test('host submits current tool schemas, freezes step reads, commits one edit, and reverts through the review API', async () => {
  const repo = new Repository(':memory:');
  repo.transaction((s) => {
    s.graph = base();
    s.graphRevision = 1;
    s.provider.supportsTools = true;
    s.provider.model = 'fixture';
  });
  repo.credential = 'fixture-only';
  let step = 0;
  const requests = [];
  const call = (name, args, id) => ({ id: 'model-call-' + id, name, arguments: JSON.stringify(args) });
  const caller = async (_config, _credential, request) => {
    requests.push(request);
    step++;
    const ref = Object.entries(repo.state.canvasGraphReferences[A].aliases).find(([, raw]) => raw === N)?.[0];
    const calls =
      step === 1
        ? [
            call('graph_read', { refs: [ref] }, 1),
            call('graph_edit', { reason: 'same-step check', operations: [{ ...rename, id: ref }] }, 2),
          ]
        : step === 2
          ? [call('graph_edit', { reason: 'requested rename', operations: [{ ...rename, id: ref }] }, 3)]
          : [call('task_finish', { outcome: 'success', text: 'done' }, 4)];
    return { text: '', toolCalls: calls, finishReason: 'tool_calls', inputTokens: 100, outputTokens: 20 };
  };
  const runtime = new Runtime(repo, caller),
    sessions = new SessionService(repo, (state, session) => runtime.assembleCreatedSession(state, session));
  try {
    const session = sessions.create({ canvasId: A }),
      task = runtime.send({ sessionId: session.id, text: 'rename', clientMessageId: 'request-1', intent: 'new' });
    const deadline = Date.now() + 10000;
    while (
      Date.now() < deadline &&
      !['completed', 'failed', 'paused', 'waiting_user'].includes(runtime.getTask(task.id).status)
    )
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      runtime.getTask(task.id).status,
      'completed',
      JSON.stringify({
        error: runtime.getTask(task.id).error,
        calls: repo.state.toolCalls.map((c) => [c.name, c.result]),
      })
    );
    assert.equal(repo.state.toolCalls[1].status, 'rejected');
    assert.match(repo.state.toolCalls[1].result, /READ_REQUIRED/);
    assert.equal(repo.state.toolCalls[2].status, 'completed');
    assert.equal(repo.state.graph.nodes[N].name, 'new name');
    assert.equal(repo.state.changes.length, 1);
    assert.equal(repo.state.canvasChangelog.at(-1).actor, 'ai');
    assert.ok(requests.every((r) => r.tools.filter((t) => t.name.startsWith('graph_')).length === 6));
    assert.equal(repo.state.workspaces[0].frozenReads?.length ?? 0, 0);
    const change = repo.state.changes[0],
      preview = runtime.previewReview({ canvasId: A, groupIds: [change.review.groupId], action: 'revert' });
    runtime.applyReview({ planToken: preview.planToken, requestId: 'decide-1' });
    assert.equal(repo.state.graph.nodes[N].name, N);
    assert.equal(repo.state.canvasChangelog.at(-1).actor, 'review_revert');
  } finally {
    await runtime.dispose();
    repo.close();
  }
});

test('pages long UTF-16 bodies and metadata without granting a full read from a preview', async () => {
  const g = base(),
    seen = {};
  g.nodes[N] = {
    ...g.nodes[N],
    name: '标题'.repeat(240),
    content: '图😀'.repeat(400),
    design: { type: 'combination', pros: '优势'.repeat(200) },
  };
  const listed = await read(g, seen, 'graph_list', {});
  assert.ok(listed.items.find((item) => item.refId === N).nameTruncated);
  assert.ok(!seen[N].hasName);
  for (const field of ['content', 'name', 'design']) {
    let at = 0,
      text = '';
    const expected = field === 'design' ? JSON.stringify(g.nodes[N].design) : g.nodes[N][field];
    while (at < expected.length) {
      const data = await read(g, seen, 'graph_read', { refs: [N], fields: [field], start: at, budget: 128 });
      const row = data.items[0],
        fragment = field === 'content' ? row.content : row[field].text;
      assert.ok(fragment.length > 0);
      text += fragment;
      at += fragment.length;
      if (at < expected.length) {
        assert.equal(data.truncated[0].nextStart, at);
        assert.ok(!seen[N].fullBody);
      }
    }
    assert.equal(text, expected);
  }
  assert.equal(seen[N].fullBody, true);
  assert.equal(seen[N].metaPrefix, undefined);
});
test('batch expansion counts edited fields and reports stale hits together', async () => {
  const seen = {},
    g = base(),
    op = { op: 'batchReplace', find: 'b', replace: 'j', maxReplacements: 500 };
  await read(g, seen, 'graph_read', { refs: [N, M] });
  const stale = change(change(g, N, 'byte'), M, 'beta');
  await assert.rejects(edit(stale, seen, [op]), (err) => {
    assert.equal(err.code, 'STALE_TARGET');
    assert.deepEqual(err.details.staleRefs.map((x) => x.refId).sort(), [M, N].sort());
    assert.equal(staleInline(err, canvasObjects(stale, A), {}, 2).inlineCurrent.length, 2);
    return true;
  });
  const ids = Array.from({ length: 201 }, (_, i) => 'test-' + i);
  const many = normalizedGraph({
    ...emptyGraph(),
    canvases: [view(A, ids)],
    nodes: Object.fromEntries(ids.map((id) => [id, node(id, 'b')])),
  });
  await assert.rejects(edit(many, {}, [op]), /200/);
  assert.equal(many.nodes[ids[0]].content, 'b');
  const manyHits = change(g, N, 'b'.repeat(500));
  assert.equal((await edit(manyHits, {}, [{ ...op, refs: [N] }])).planned.nodes[N].content, 'j'.repeat(500));
  const boundary = await edit(
    g,
    seen,
    Array.from({ length: 200 }, (_, i) => ({ ...rename, name: 'step ' + i }))
  );
  assert.equal(boundary.planned.nodes[N].name, 'step 199');
});
test('duplicate into a document makes independent ordinary children and unmount preserves the library', async () => {
  const g = shared(),
    seen = await full(g, [D]);
  const p = await edit(g, seen, [{ op: 'duplicate', id: D, parentId: D, tempId: 'copied', name: 'copy' }]);
  const copy = p.planned.documents[p.temporary.copied],
    child = copy.childNodeIds[0];
  assert.equal(copy.kind, 'subgraph');
  assert.notEqual(child, N);
  assert.equal(p.planned.nodes[child].content, g.nodes[N].content);
  validateStructure(p.planned);
  const removed = await edit(g, seen, [{ op: 'unmountDocument', id: D }]);
  assert.ok(removed.planned.documents[D]);
  assert.ok(!canvasObjects(removed.planned, A).has(D));
  assert.ok(canvasObjects(removed.planned, B).has(D));
});
test('host replans once after a manual drag, claims new documents, and rejects complete batches during user edits', async () => {
  const repo = new Repository(':memory:');
  repo.transaction((s) => {
    s.graph = base();
    s.graphRevision = 1;
    s.provider.supportsTools = true;
    s.provider.model = 'fixture';
  });
  repo.credential = 'fixture-only';
  let step = 0,
    layouts = 0,
    dragged;
  const invoke = (name, args) => ({ id: 'host-' + step + '-' + name, name, arguments: JSON.stringify(args) });
  const alias = (id) =>
    Object.entries(repo.state.canvasGraphReferences[A].aliases).find(([, ref]) => ref === id)?.[0];
  const caller = async () => {
    step++;
    let calls;
    if (step === 1)
      calls = [
        invoke('graph_read', { refs: [alias(N)] }),
        invoke('graph_edit', {
          reason: 'create tree',
          operations: [
            {
              op: 'createDocument',
              name: 'draft',
              tempId: 'doc',
              children: [{ op: 'createNode', name: 'child', tempId: 'child' }],
            },
          ],
        }),
      ];
    else if (step <= 4) {
      const doc = Object.values(repo.state.graph.documents).find((d) => d.name === 'draft');
      assert.ok(alias(doc.documentId));
      runtime.editing(N, 'content', step === 2);
      runtime.positioning(N, step === 3);
      calls = [
        invoke('graph_edit', {
          reason: 'edit both',
          operations: [
            { op: 'updateDocument', id: alias(doc.documentId), name: 'reviewed' },
            { op: 'updateNode', id: alias(N), name: 'checked' },
          ],
        }),
      ];
    } else calls = [invoke('task_finish', { outcome: 'success', text: 'done' })];
    return { text: '', toolCalls: calls, finishReason: 'tool_calls', inputTokens: 100, outputTokens: 20 };
  };
  const planner = async (graph, options, signal) => {
    const result = await planRelationshipLayout(graph, options, signal);
    if (++layouts === 1) {
      await runtime.mutateGraph({
        canvasId: A,
        command: { type: 'moveBlock', id: N, parentId: A, point: { x: 735, y: 519 } },
      });
      dragged = repo.state.graph.canvases[0].placements[N];
    }
    return result;
  };
  const runtime = new Runtime(repo, caller, undefined, planner),
    sessions = new SessionService(repo, (s, session) => runtime.assembleCreatedSession(s, session));
  try {
    const session = sessions.create({ canvasId: A }),
      task = runtime.send({ sessionId: session.id, text: 'edit', clientMessageId: 'host-race', intent: 'new' });
    const deadline = Date.now() + 10000;
    while (
      Date.now() < deadline &&
      !['completed', 'failed', 'paused', 'waiting_user'].includes(runtime.getTask(task.id).status)
    )
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      runtime.getTask(task.id).status,
      'completed',
      JSON.stringify(repo.state.toolCalls.map((c) => [c.name, c.result]))
    );
    assert.equal(layouts, 2);
    assert.deepEqual(repo.state.graph.canvases[0].placements[N], dragged);
    const calls = repo.state.toolCalls.filter((c) => c.name === 'graph_edit').map((c) => JSON.parse(c.result));
    assert.deepEqual(
      calls.map((c) => c.code ?? c.status),
      ['committed', 'USER_EDITING', 'USER_POSITIONING', 'committed']
    );
    assert.equal(repo.state.graph.nodes[N].name, 'checked');
    assert.ok(Object.values(repo.state.graph.documents).some((d) => d.name === 'reviewed'));
    assert.equal(repo.state.changes.filter((c) => c.taskId === task.id).length, 2);
    validateStructure(repo.state.graph);
  } finally {
    await runtime.dispose();
    repo.close();
  }
});

test('ordered collection pages establish membership and detect edge changes between pages', async () => {
  const g = normalizedGraph({
    ...emptyGraph(),
    nodes: { [N]: node(N), [M]: node(M), third: node('third') },
    canvases: [{ ...view(A, ['folder']), directories: { folder: { name: 'Folder', childIds: [N, M, 'third'] } } }],
    edges: [
      { edgeId: 'e-a', sourceNodeId: N, targetNodeId: M, edgeContent: '1', directed: true },
      { edgeId: 'e-b', sourceNodeId: N, targetNodeId: 'third', edgeContent: '2', directed: true },
    ],
  });
  const seen = {};
  await read(g, seen, 'graph_read', { refs: ['folder'], fields: ['children'], end: 1 });
  await assert.rejects(
    edit(g, seen, [{ op: 'deleteSubgraph', id: 'folder', mode: 'promote' }]),
    fails('READ_REQUIRED')
  );
  await read(g, seen, 'graph_read', { refs: ['folder'], fields: ['children'], start: 1 });
  assert.ok(seen.folder.hasMembers);
  assert.ok(
    !(await edit(g, seen, [{ op: 'deleteSubgraph', id: 'folder', mode: 'promote' }])).planned.canvases[0]
      .directories.folder
  );
  await read(g, seen, 'graph_read', { refs: [N], fields: ['edges'], end: 1 });
  const updated = { ...g, edges: g.edges.map((e) => ({ ...e, edgeContent: e.edgeContent + ' edit' })) };
  await read(updated, seen, 'graph_read', { refs: [N], fields: ['edges'], start: 1 });
  assert.equal(seen[N].edgeHash, undefined);
  await read(updated, seen, 'graph_read', { refs: [N], fields: ['edges'], end: 1 });
  await read(updated, seen, 'graph_read', { refs: [N], fields: ['edges'], start: 1 });
  assert.equal(seen[N].edgeHash, canvasObjects(updated, A).get(N).edgeHash);
  assert.equal((await read(g, {}, 'graph_search', { pathSegments: [N] })).total, 0);
  assert.equal((await read(g, {}, 'graph_search', { under: 'folder', pathSegments: [N] })).total, 1);
});

test('audit fixes: batchReplace deleted refs, caseSensitive default, flatten next-graph, and review labels', async () => {
  const g = normalizedGraph({
    ...emptyGraph(),
    nodes: { [N]: node(N, 'Id and idea'), [M]: node(M, 'keep') },
    canvases: [{ ...view(A, ['folder', N, M]), directories: { folder: { name: 'Folder', childIds: [] } } }],
  });
  // batchReplace defaults to case-sensitive and flags deleted previously-seen refs as STALE_TARGET
  const pCase = await edit(g, {}, [{ op: 'batchReplace', find: 'Id', replace: 'ID', refs: [N] }]);
  assert.equal(pCase.planned.nodes[N].content, 'ID and idea');
  const pInsens = await edit(g, {}, [{ op: 'batchReplace', find: 'id', replace: 'ID', refs: [N], caseSensitive: false }]);
  assert.equal(pInsens.planned.nodes[N].content, 'ID and IDea');
  const seen = {};
  await read(g, seen, 'graph_read', { refs: [N, 'folder'] });
  const afterDelete = planMutation(g, A, { type: 'deleteNode', id: N }).state;
  await assert.rejects(
    edit(afterDelete, seen, [{ op: 'batchReplace', find: 'Id', replace: 'ID', refs: [N] }]),
    (err: { code?: string; details?: { staleRefs?: Array<{ refId: string; reason: string }> } }) =>
      err.code === 'STALE_TARGET' && err.details?.staleRefs?.[0]?.refId === N && err.details?.staleRefs?.[0]?.reason === 'deleted'
  );
  // review unit labels reflect document/duplicate/unmount operations cleanly
  const pDoc = await edit(g, seen, [
    { op: 'toDocument', id: 'folder' },
    { op: 'updateDocument', id: 'folder', name: 'Renamed' },
    { op: 'duplicate', id: N, name: 'AlphaCopy' },
    { op: 'unmountDocument', id: 'folder' },
  ]);
  assert.deepEqual(
    pDoc.reviewUnits.map((u) => u.label),
    ['转为图文档 Folder', '修改 Folder · 名称', '复制 AlphaCopy', '移出画布 Renamed']
  );
  // flattenNestedDocuments checks post-detach sharing so an unshared outer subgraph stays a subgraph
  const legacy = {
    ...emptyGraph(),
    nodes: { [N]: node(N) },
    documents: {
      [S]: doc(S, 'subgraph', [], [D]),
      [D]: doc(D, 'document', [N], []),
    },
    canvases: [view(A, [S]), view(B, [D])],
  };
  const flat = flattenNestedDocuments(legacy);
  assert.equal(flat.documents[D].kind, 'document');
  assert.equal(flat.documents[S].kind, 'subgraph');
  assert.deepEqual(flat.documents[S].childDocumentIds, []);
  validateStructure(flat);
});
