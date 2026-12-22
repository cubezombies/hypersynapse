import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import type { GraphFilters, ResultOf } from '@engram/protocol';
import { api } from '../bridge.js';
import { el, append, button, alertBox } from '../text.js';

cytoscape.use(fcose);

type Snapshot = ResultOf<'graph.snapshot'>;
type GNode = Snapshot['nodes'][number];
type GEdge = Snapshot['edges'][number];

/** One colour per kind, readable on both the dark and the light surface. */
export const KIND_COLOURS: Record<string, string> = {
  rule: '#f97316', preference: '#a78bfa', knowledge: '#38bdf8', skill: '#22c55e', episode: '#eab308',
  lesson: '#f472b6', goal: '#2dd4bf', entity: '#94a3b8', source: '#84cc16'
};
const EDGE_COLOUR = '#64748b';
const CONTRADICTS = '#ef4444';
const LABEL_MAX = 40;

const isGroup = (n: { type?: string; kind?: string }) => n.type === 'cluster' || n.kind === 'entity';

function nodeElement(n: GNode): cytoscape.ElementDefinition {
  const label = n.title.length > LABEL_MAX ? `${n.title.slice(0, LABEL_MAX)}…` : n.title;
  const size = isGroup(n) ? 24 + 6 * Math.log2(1 + (n.memberCount ?? 0)) : 20 + 30 * (n.confidence ?? 0);
  return { group: 'nodes', data: { id: n.id, label, kind: n.kind ?? '', type: n.type, size, status: n.status ?? '', trust: n.trust ?? '' } };
}

const edgeElement = (e: GEdge): cytoscape.ElementDefinition =>
  ({ group: 'edges', data: { id: e.id, source: e.from, target: e.to, type: e.type } });

/** Pure: snapshot → Cytoscape elements. Edges whose endpoints are not both present are dropped. */
export function toElements(snap: Pick<Snapshot, 'nodes' | 'edges'>, present: Set<string> = new Set()): cytoscape.ElementDefinition[] {
  const ids = new Set([...present, ...snap.nodes.map((n) => n.id)]);
  return [
    ...snap.nodes.map(nodeElement),
    ...snap.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map(edgeElement)
  ];
}

function cssVar(name: string, fallback: string): string {
  const v = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() : '';
  return v || fallback;
}

function style(): cytoscape.StylesheetJson {
  const fg = cssVar('--fg', '#f8fafc');
  const bg = cssVar('--bg', '#0f172a');
  return [
    { selector: 'node', style: {
      width: 'data(size)', height: 'data(size)', label: 'data(label)', color: fg, 'font-size': 10,
      'text-valign': 'bottom', 'text-margin-y': 4, 'text-wrap': 'ellipsis', 'text-max-width': '160px',
      'background-color': (n: cytoscape.NodeSingular) => KIND_COLOURS[n.data('kind')] ?? EDGE_COLOUR,
      'border-width': 2, 'border-color': (n: cytoscape.NodeSingular) => KIND_COLOURS[n.data('kind')] ?? EDGE_COLOUR
    } },
    { selector: 'node[type = "cluster"]', style: { shape: 'round-rectangle', 'font-weight': 'bold' } },
    { selector: 'node[kind = "entity"]', style: { shape: 'diamond' } },
    { selector: 'node[trust = "untrusted"]', style: { 'border-style': 'dotted', 'border-width': 3, 'border-color': fg } },
    { selector: 'node[kind = "rule"][status = "proposed"]', style: { 'background-color': bg } },
    { selector: 'node:selected', style: { 'border-color': fg, 'border-width': 4 } },
    { selector: 'edge', style: { width: 1.5, 'line-color': EDGE_COLOUR, 'curve-style': 'bezier', 'target-arrow-shape': 'triangle', 'target-arrow-color': EDGE_COLOUR, 'arrow-scale': 0.7 } },
    { selector: 'edge[type = "supersedes"]', style: { 'line-style': 'dashed' } },
    { selector: 'edge[type = "contradicts"]', style: { 'line-color': CONTRADICTS, 'target-arrow-color': CONTRADICTS, width: 2 } },
    { selector: 'edge[type = "cluster_member"]', style: { 'line-style': 'dotted', 'target-arrow-shape': 'none', opacity: 0.5 } }
  ] as unknown as cytoscape.StylesheetJson;
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function layoutOptions(animate: boolean, extra: Record<string, unknown> = {}): cytoscape.LayoutOptions {
  return { name: 'fcose', animate, animationDuration: 300, randomize: true, nodeDimensionsIncludeLabels: true, ...extra } as cytoscape.LayoutOptions;
}

function legendFor(cy: cytoscape.Core): HTMLElement {
  const kinds = [...new Set(cy.nodes().map((n) => n.data('kind') as string))].filter(Boolean).sort();
  const links = [...new Set(cy.edges().map((e) => e.data('type') as string))].filter((t) => t !== 'cluster_member').sort();
  const swatch = (colour: string) => {
    const s = el('span', { class: 'swatch', 'aria-hidden': 'true' });
    s.style.background = colour;
    return s;
  };
  const line = (type: string) => {
    const s = el('span', { class: `swatch-line line-${type}`, 'aria-hidden': 'true' });
    return s;
  };
  return el('ul', { class: 'legend', 'aria-label': 'Legend' },
    ...kinds.map((k) => el('li', {}, swatch(KIND_COLOURS[k] ?? EDGE_COLOUR), k)),
    ...links.map((t) => el('li', {}, line(t), t.replace(/_/g, ' '))));
}

export interface GraphOptions {
  filters(): GraphFilters;
  onOpenMemory(id: string): void;
  onShowFilters?(): void;
  /** Tests run Cytoscape without a canvas. */
  headless?: boolean;
}

/** Graph view: clusters first, expand on click, memory click opens the detail panel. */
export async function renderGraph(container: HTMLElement, opts: GraphOptions): Promise<{ cy: cytoscape.Core }> {
  const canvas = el('div', { class: 'graph', role: 'img', 'aria-label': 'Memory graph. Use the Memories list for a keyboard-friendly view.' });
  const status = el('p', { class: 'muted', role: 'status' });
  const legendSlot = el('div', {});
  const notice = el('div', {});
  const animate = !opts.headless && !reducedMotion();
  // On the page first: Cytoscape measures its container as soon as it is created, and fails on a detached one.
  append(container, el('h2', {}, 'Graph'), notice, legendSlot, canvas, status);
  const cy = cytoscape({
    container: opts.headless ? undefined : canvas,
    headless: opts.headless,
    style: style(),
    minZoom: 0.1, maxZoom: 3, wheelSensitivity: 0.3
  });

  let snap: Snapshot;
  try {
    snap = await api.graphSnapshot({ mode: 'clusters', filters: opts.filters() });
  } catch (error) {
    canvas.remove();
    notice.replaceChildren(alertBox(error));
    return { cy };
  }
  if (snap.truncated) {
    notice.replaceChildren(el('div', { class: 'banner', role: 'status' },
      `Showing ${snap.nodes.length} of ${snap.totalMatching}. Narrow the filters to see the rest. `,
      ...(opts.onShowFilters ? [button('Show filters', opts.onShowFilters, 'link')] : [])));
  }

  cy.add(toElements(snap));
  legendSlot.replaceChildren(legendFor(cy));
  if (cy.nodes().length === 0) status.textContent = 'Nothing matches these filters.';
  cy.layout(layoutOptions(animate)).run();

  const expanded = new Set<string>();
  cy.on('tap', 'node', (evt) => {
    const node = evt.target as cytoscape.NodeSingular;
    const id = node.id();
    if (!isGroup({ type: node.data('type'), kind: node.data('kind') })) {
      opts.onOpenMemory(id);
      return;
    }
    if (expanded.has(id)) return;
    expanded.add(id);
    status.textContent = `Expanding ${node.data('label')}…`;
    void api.graphExpand({ clusterId: id, filters: opts.filters() }).then((res) => {
      const present = new Set(cy.nodes().map((n) => n.id()));
      const fresh = toElements(res, present).filter((x) => cy.getElementById(x.data.id as string).empty());
      cy.add(fresh);
      legendSlot.replaceChildren(legendFor(cy));
      const hood = cy.getElementById(id).closedNeighborhood();
      hood.layout(layoutOptions(animate, { randomize: false, fit: false })).run();
      status.textContent = `${res.nodes.length} added from ${node.data('label')}.`;
    }, (error) => {
      expanded.delete(id);
      status.replaceChildren(alertBox(error));
    });
  });

  return { cy };
}
