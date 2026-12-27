import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { GraphNodeData } from '@pattern-stack/graph-components';
import type { HealthResponse, RunStepName, SerializedDomainGraph, StudioFile, UnreadFile } from '@studio-shared';

import { api, streamRun } from './api/client';
import { describeError } from './api/describe-error';
import { adaptDomainGraph } from './adapters/schema-adapter';
import type { AdaptedGraph } from './adapters/schema-adapter';
import type { StudioEdgeData } from './graph/edge-kinds';
import type { Selection } from './graph/selection';
import { GraphPane } from './graph/GraphPane';
import { FLOAT_INHERITANCE } from './graph/FloatingBase';
import type { SpineOrder } from './graph/spine';
import { SPINE_ORDER_OPTIONS, loadSpineOrder, storeSpineOrder } from './spine-order';
import { Inspector } from './inspector/Inspector';
import { InspectorRail } from './inspector/InspectorRail';
import type { InspectorTab } from './inspector/Inspector';
import type { SurfaceState } from './inspector/ApiTab';
import { Drawer } from './drawer/Drawer';
import type { DrawerTab } from './drawer/Drawer';
import type { AccessState } from './drawer/AccessView';
import { RUN_STEPS, initialRunState, isRunInFlight, runReducer } from './drawer/run-state';
import { Button, Dot, Segmented, Spinner, Toggle } from './ui/primitives';
import { useThemePreference } from './theme/use-theme';
import {
  FULLSCREEN_SHORTCUT,
  INSPECTOR_SHORTCUT,
  initialPanels,
  isFullscreen,
  loadInspectorOpen,
  panelsReducer,
  rememberedInspectorOpen,
  shortcutAction,
  storeInspectorOpen,
} from './panels';
import type { ThemePreference } from './theme/theme';

const THEME_OPTIONS: readonly { id: ThemePreference; label: string; title: string }[] = [
  { id: 'system', label: 'Auto', title: 'Follow the system appearance' },
  { id: 'light', label: 'Light', title: 'Always light' },
  { id: 'dark', label: 'Dark', title: 'Always dark' },
];

const browserStorage = (): Storage | undefined => (typeof window === 'undefined' ? undefined : window.localStorage);

const EMPTY_GRAPH: AdaptedGraph = { nodes: [], edges: [] };

interface GraphState {
  /** The server's graph as it came; adapted for the canvas under the reader's spine order. */
  raw: SerializedDomainGraph | null;
  counts: { entities: number; junctions: number; relationships: number } | null;
  /** The definition files the graph lacks something of, each with its reason. */
  unread: readonly UnreadFile[];
  loading: boolean;
  error?: { title: string; detail?: string };
}

/**
 * Studio.
 *
 * Three regions, fixed in place: the model graph on the left, the inspector on
 * the right, the run log and diff in a drawer along the bottom. The inspector
 * and drawer are resizable; nothing resizes itself, so a streaming run cannot
 * move anything the reader is looking at. Either side panel collapses (`]` for
 * the inspector), and full-screen canvas (`\`) hides both and gives them back
 * as they were (`panels.ts`).
 */
export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [graph, setGraph] = useState<GraphState>({ raw: null, counts: null, unread: [], loading: true });
  const [surface, setSurface] = useState<SurfaceState>({ status: 'loading' });
  const [access, setAccess] = useState<AccessState>({ status: 'loading' });
  const [files, setFiles] = useState<StudioFile[]>([]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [graphQuery, setGraphQuery] = useState('');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('detail');
  const [inspectorWidth, setInspectorWidth] = useState(420);
  const [dirty, setDirty] = useState(false);

  const [run, dispatch] = useReducer(runReducer, initialRunState);
  const [steps, setSteps] = useState<Record<RunStepName, boolean>>({
    generate: true,
    dbPush: false,
    restart: false,
  });
  const [panels, dispatchPanels] = useReducer(panelsReducer, undefined, () =>
    initialPanels(loadInspectorOpen(browserStorage)),
  );
  const { inspectorOpen, drawerOpen } = panels;
  const fullscreen = isFullscreen(panels);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('log');
  const [drawerHeight, setDrawerHeight] = useState(240);
  const [themePreference, setThemePreference] = useThemePreference();
  const [spineOrder, setSpineOrder] = useState<SpineOrder>(() => loadSpineOrder(browserStorage));
  useEffect(() => storeSpineOrder(browserStorage, spineOrder), [spineOrder]);

  const unsubscribe = useRef<(() => void) | null>(null);

  // ── Panels ───────────────────────────────────────────────────────────────

  const rememberedInspector = rememberedInspectorOpen(panels);
  useEffect(() => storeInspectorOpen(browserStorage, rememberedInspector), [rememberedInspector]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = shortcutAction({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        target: event.target instanceof Element ? event.target : null,
      });
      if (action == null) return;
      event.preventDefault();
      dispatchPanels(action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // A change to which panels show changes the canvas's room, so the canvas
  // refits once it has been re-measured. Dragging a panel's edge does not
  // change this key and keeps the canvas's own rule (refit on a re-wrap).
  const panelKey = `inspector:${inspectorOpen ? 'open' : 'closed'} drawer:${drawerOpen ? 'open' : 'closed'}`;

  // ── Loading ──────────────────────────────────────────────────────────────

  const loadGraph = useCallback(() => {
    setGraph((prev) => ({ ...prev, loading: true, error: undefined }));
    return api
      .graph()
      .then((res) => {
        setGraph({
          raw: res.graph,
          counts: { entities: res.entities, junctions: res.junctions, relationships: res.relationships },
          unread: res.unread,
          loading: false,
        });
      })
      .catch((err: unknown) => {
        setGraph({ raw: null, counts: null, unread: [], loading: false, error: describeError(err, 'Could not load the model') });
      });
  }, []);

  // Its own request, its own state: a surface that fails to derive shows in the
  // API tab, and the canvas — drawn from the graph — is untouched by it.
  const loadSurface = useCallback(() => {
    setSurface((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }));
    return api
      .surface()
      .then((res) => setSurface({ status: 'ready', surface: res.surface }))
      .catch((err: unknown) =>
        setSurface({ status: 'error', error: describeError(err, 'Could not derive the API surface') }),
      );
  }, []);

  // Who can do what (ACCESS-1): its own request and state, as the surface's.
  const loadAccess = useCallback(() => {
    setAccess((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }));
    return api
      .access()
      .then((res) => setAccess({ status: 'ready', access: res.access }))
      .catch((err: unknown) =>
        setAccess({ status: 'error', error: describeError(err, 'Could not work out who can do what') }),
      );
  }, []);

  const loadFiles = useCallback(
    () => api.listFiles().then(setFiles).catch(() => setFiles([])),
    [],
  );

  const reload = useCallback(() => {
    void loadGraph();
    void loadSurface();
    void loadAccess();
    void loadFiles();
  }, [loadGraph, loadSurface, loadAccess, loadFiles]);

  useEffect(() => {
    api
      .health()
      .then((res) => {
        setHealth(res);
        setHealthError(null);
        reload();
      })
      .catch((err: unknown) => {
        const described = describeError(err, 'Could not reach the Studio server');
        setHealthError(described.title);
        setGraph({ raw: null, counts: null, unread: [], loading: false, error: described });
        setSurface({ status: 'error', error: described });
      });
  }, [reload]);

  // Leaving with unsaved YAML is almost always a mis-click.
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty]);

  useEffect(() => () => unsubscribe.current?.(), []);

  // ── Generate ─────────────────────────────────────────────────────────────

  const selectedSteps = useMemo(
    () => RUN_STEPS.map((s) => s.name).filter((name) => steps[name]),
    [steps],
  );

  const generate = useCallback(() => {
    if (selectedSteps.length === 0) return;
    unsubscribe.current?.();
    dispatch({ type: 'start' });
    setDrawerTab('log');
    dispatchPanels({ type: 'open-drawer' });

    api
      .generate(selectedSteps)
      .then(({ runId }) => {
        dispatch({ type: 'started', runId });
        unsubscribe.current = streamRun(runId, {
          onEvent: (event) => {
            dispatch({ type: 'event', event });
            if (event.type === 'done') {
              // The run rewrote the project, so the graph on screen is stale.
              reload();
              // Show what it produced rather than making the reader find it.
              if (event.diff.files.length > 0) setDrawerTab('diff');
            }
          },
          onError: (message) => dispatch({ type: 'failed', message }),
        });
      })
      .catch((err: unknown) => {
        const described = describeError(err, 'Could not start the run');
        dispatch({
          type: 'failed',
          message: described.detail != null ? `${described.title} — ${described.detail}` : described.title,
        });
      });
  }, [selectedSteps, reload]);

  // ── Derived ──────────────────────────────────────────────────────────────

  // The spine rule runs here, once per graph and order (`graph/spine.ts`), so
  // switching the order re-trees the canvas without a round trip.
  const graphData: AdaptedGraph = useMemo(
    () => (graph.raw != null ? adaptDomainGraph(graph.raw, spineOrder) : EMPTY_GRAPH),
    [graph.raw, spineOrder],
  );

  const selectedNode: GraphNodeData | null = useMemo(
    () => (selection?.kind === 'node' ? (graphData.nodes.find((n) => n.id === selection.id) ?? null) : null),
    [graphData.nodes, selection],
  );

  const selectedEdge: StudioEdgeData | null = useMemo(
    () => (selection?.kind === 'edge' ? (graphData.edges.find((e) => e.id === selection.id) ?? null) : null),
    [graphData.edges, selection],
  );

  const lines = useMemo(() => {
    const spine = graphData.edges.filter((e) => e.treeRole === 'spine').length;
    return { spine, secondary: graphData.edges.length - spine };
  }, [graphData.edges]);

  const entityNames = useMemo(
    () => graphData.nodes.filter((n) => n.kind === 'entity').map((n) => n.id).sort(),
    [graphData.nodes],
  );

  // Selecting a node is a request to look at it; the inspector follows.
  // An edge has one thing to show — what its relation generates — so
  // selecting one opens the API tab.
  const select = useCallback((next: Selection | null) => {
    setSelection(next);
    if (next?.kind === 'edge') setInspectorTab('api');
    // The API tab stays put too, so clicking through entities compares their surfaces.
    else if (next != null) setInspectorTab((tab) => (tab === 'relate' || tab === 'api' ? tab : 'detail'));
  }, []);

  const startInspectorDrag = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = inspectorWidth;
    const move = (e: PointerEvent) => {
      setInspectorWidth(Math.min(Math.max(startWidth + (startX - e.clientX), 320), window.innerWidth - 400));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const inFlight = isRunInFlight(run);

  const selectionName =
    selectedNode?.label ??
    (selectedEdge != null ? (selectedEdge.relationId ?? `${selectedEdge.source} → ${selectedEdge.target}`) : null);
  const hideInspectorLabel = `Hide the inspector (${INSPECTOR_SHORTCUT})`;
  const showInspectorLabel = `Show the inspector (${INSPECTOR_SHORTCUT})`;
  const fullscreenLabel = fullscreen
    ? `Exit full-screen canvas — restore the panels (${FULLSCREEN_SHORTCUT})`
    : `Full-screen canvas — hide the inspector and drawer (${FULLSCREEN_SHORTCUT})`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--sp-3)',
          flex: '0 0 var(--h-header)',
          height: 'var(--h-header)',
          padding: '0 var(--sp-4)',
          borderBottom: '1px solid var(--s-line)',
          background: 'var(--s-chrome)',
        }}
      >
        <span style={{ fontWeight: 600, fontSize: 13.5, letterSpacing: '-0.01em' }}>Studio</span>

        <span
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 'var(--sp-2)',
            fontSize: 11.5,
            color: 'var(--t-muted)',
            fontFamily: 'var(--font-mono)',
            minWidth: 0,
            // A crowded header shrinks this span to nothing; its contents must not paint over the counts.
            overflow: 'hidden',
          }}
        >
          <Dot color={healthError != null ? 'var(--danger)' : health != null ? 'var(--ok)' : 'var(--warn)'} />
          {health != null ? (
            <>
              {/* A project path is truncated from the left, so the directory
                  that identifies it survives. `direction: rtl` does that, and
                  is only ever applied to a path — on a sentence it would move
                  the trailing punctuation to the front. */}
              <span
                title={health.projectDir}
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  direction: 'rtl',
                }}
              >
                {health.projectDir}
              </span>
              <span style={{ flex: '0 0 auto' }}>v{health.cliVersion}</span>
            </>
          ) : (
            // The full message is already stated in the pane below; the header
            // only has to say which of the two states this is.
            <span style={{ flex: '0 0 auto', color: healthError != null ? 'var(--danger)' : undefined }}>
              {healthError != null ? 'disconnected' : 'connecting…'}
            </span>
          )}
        </span>

        {graph.counts != null && (
          <span
            style={{
              display: 'flex',
              flex: '0 0 auto',
              gap: 'var(--sp-3)',
              fontSize: 11.5,
              color: 'var(--t-muted)',
              whiteSpace: 'nowrap',
            }}
          >
            {/* Each count names its unit: junction and relationship counts are
                YAML files, not lines — a model with foreign keys and no
                relationship file draws lines and still has 0 relationship files. */}
            <span>{count(graph.counts.entities, 'entity', 'entities')}</span>
            <span>{count(graph.counts.junctions, 'junction file')}</span>
            <span>{count(graph.counts.relationships, 'relationship file')}</span>
            <span title="Lines on the canvas: spine lines shape the tree, secondary lines are every other foreign key">
              {count(lines.spine + lines.secondary, 'line')} ({lines.spine} spine, {lines.secondary} secondary)
            </span>
          </span>
        )}

        {/* Only the project path gives way when the header is short of room. */}
        <div style={{ marginLeft: 'auto', flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 'var(--sp-3)' }}>
          {/* The active spine order (STUDIO-6): "Spine first: Inheritance | Ownership". */}
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--sp-1)', fontSize: 11.5, color: 'var(--t-muted)' }}>
            Spine first:
            <Segmented options={SPINE_ORDER_OPTIONS} value={spineOrder} onChange={setSpineOrder} label="Spine order" />
          </span>
          <Segmented options={THEME_OPTIONS} value={themePreference} onChange={setThemePreference} label="Theme" />
          {RUN_STEPS.map((step) => (
            <Toggle
              key={step.name}
              checked={steps[step.name]}
              onChange={(v) => setSteps((prev) => ({ ...prev, [step.name]: v }))}
              label={step.label}
            />
          ))}
          <Button
            size="sm"
            onClick={() => dispatchPanels({ type: 'toggle-fullscreen' })}
            title={fullscreenLabel}
            ariaLabel={fullscreenLabel}
          >
            {fullscreen ? 'Exit full screen' : 'Full screen'}
          </Button>
          <Button size="sm" onClick={reload} disabled={graph.loading}>
            Reload
          </Button>
          <Button
            tone="primary"
            onClick={generate}
            disabled={inFlight || selectedSteps.length === 0 || health == null}
            icon={inFlight ? <Spinner size={11} /> : undefined}
            title={selectedSteps.length === 0 ? 'Select at least one step' : 'Run the selected steps'}
          >
            {inFlight ? 'Running…' : 'Generate'}
          </Button>
        </div>
      </header>

      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <GraphPane
            nodes={graphData.nodes}
            edges={graphData.edges}
            loading={graph.loading}
            error={graph.error}
            unread={graph.unread}
            selection={selection}
            onSelect={select}
            onRetry={reload}
            fitKey={panelKey}
            query={graphQuery}
            onQueryChange={setGraphQuery}
            floatInheritance={FLOAT_INHERITANCE && spineOrder === 'ownership-first'}
          />
        </div>

        {inspectorOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the inspector"
            onPointerDown={startInspectorDrag}
            style={{ flex: '0 0 4px', cursor: 'col-resize', background: 'transparent' }}
          />
        )}

        {!inspectorOpen && (
          <InspectorRail
            selectionName={selectionName}
            onExpand={() => dispatchPanels({ type: 'toggle-inspector' })}
            expandLabel={showInspectorLabel}
          />
        )}

        {/* Hidden, never unmounted: the inspector holds unsaved YAML, and a
            collapse must not throw the edit away. */}
        <div
          style={{ flex: `0 0 ${inspectorWidth}px`, minWidth: 0, display: inspectorOpen ? undefined : 'none' }}
          aria-hidden={inspectorOpen ? undefined : true}
        >
          <Inspector
            node={selectedNode}
            edge={selectedEdge}
            files={files}
            entities={entityNames}
            tab={inspectorTab}
            onTabChange={setInspectorTab}
            surface={surface}
            onRetrySurface={() => void loadSurface()}
            onProjectChanged={reload}
            onDirtyChange={setDirty}
            trailing={
              <Button
                size="sm"
                tone="ghost"
                onClick={() => dispatchPanels({ type: 'toggle-inspector' })}
                title={hideInspectorLabel}
                ariaLabel={hideInspectorLabel}
              >
                Hide ▸
              </Button>
            }
          />
        </div>
      </div>

      <Drawer
        run={run}
        open={drawerOpen}
        onToggle={() => dispatchPanels({ type: 'toggle-drawer' })}
        tab={drawerTab}
        onTabChange={setDrawerTab}
        height={drawerHeight}
        onResize={setDrawerHeight}
        access={access}
        onRetryAccess={() => void loadAccess()}
      />
    </div>
  );
}

/** `1 relationship`, `2 relationships` — the header reads as prose, not a table. */
function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}
