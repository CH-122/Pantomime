import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Menu,
  Modal,
  Segmented,
  Space,
  Spin,
  Tag,
  Typography,
  message as antMessage,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  AimOutlined,
  ApartmentOutlined,
  CheckOutlined,
  BorderOutlined,
  CloseOutlined,
  CompressOutlined,
  DeleteOutlined,
  ExpandAltOutlined,
  NodeCollapseOutlined,
  NodeExpandOutlined,
  PlusOutlined,
  ReloadOutlined,
  RollbackOutlined,
} from '@ant-design/icons';
import {
  Graph,
  NodeEvent,
  type GraphData,
  type IElementEvent,
  type NodeData,
} from '@antv/g6';
import type {
  KnowledgeDocumentMeta,
  KnowledgeGraphDraft,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  createKnowledgeDraftNode,
  deleteKnowledgeDraftNode,
  getKnowledgeDraft,
  getPublishedKnowledge,
  listKnowledgeDocuments,
} from '../knowledgeApi';
import {
  GraphDraftNodePanel,
  quickReviewNode,
} from './graph/GraphDraftNodePanel';
import {
  REL_COLOR,
  REL_LABEL,
  allowedIds,
  buildSource,
  deriveScene,
  initialViewState,
  isPageId,
  reduceGraphView,
  resolveNodeKind,
  resolveTitle,
  reviewLabel,
  type GraphCommand,
  type GraphSource,
  type GraphViewState,
  type LayerVisibility,
  type SceneNode,
} from './graph/graph-view-model';

const CLICK_DELAY_MS = 220;

export function GraphPage({ system }: { system: ConnectedSystem }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<Graph | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);
  const menuCloseGuardUntilRef = useRef(0);
  const resizeTimerRef = useRef<number | null>(null);
  const appliedStructureRef = useRef<string | null>(null);
  const structureKeyRef = useRef('');

  const [draft, setDraft] = useState<KnowledgeGraphDraft | null>(null);
  const [published, setPublished] = useState<PlatformKnowledgePackage | null>(
    null,
  );
  const [docs, setDocs] = useState<KnowledgeDocumentMeta[]>([]);
  const [dataReady, setDataReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<GraphViewState>(initialViewState);
  const [editBusy, setEditBusy] = useState(false);

  const handlersRef = useRef({
    onSelect: (_id: string) => {},
    onExpand: (_id: string) => {},
    onContextMenu: (_id: string, _x: number, _y: number) => {},
    onClear: () => {},
  });

  useEffect(() => {
    return () => {
      if (clickTimerRef.current != null) window.clearTimeout(clickTimerRef.current);
      if (resizeTimerRef.current != null) window.clearTimeout(resizeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setDataReady(false);
    (async () => {
      try {
        const [d, p, docList] = await Promise.all([
          getKnowledgeDraft(system.id),
          getPublishedKnowledge(system.id),
          listKnowledgeDocuments(system.id).catch(() => []),
        ]);
        if (cancelled) return;
        setDraft(d);
        setPublished(p);
        setDocs(docList);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setDataReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [system.id]);

  const source = useMemo((): GraphSource | null => {
    const graph =
      view.policy.mode === 'draft' ? draft?.graph : published?.graph;
    const mentions =
      view.policy.mode === 'draft'
        ? draft?.pageMentions
        : published?.pageMentions;
    if (!graph) return null;
    return buildSource(
      graph.nodes,
      mentions ?? [],
      graph.edges,
      view.policy.mode,
    );
  }, [view.policy.mode, draft, published]);

  const sourceKey = useMemo(() => {
    if (!source) return '';
    const stamp =
      view.policy.mode === 'draft'
        ? (draft?.updatedAt ?? '')
        : (published?.publishedAt ?? '');
    return `${view.policy.mode}|${stamp}|${source.features.length}|${source.edges.length}|${source.seedModuleIds.join(',')}`;
  }, [source, view.policy.mode, draft?.updatedAt, published?.publishedAt]);

  const sourceKeyRef = useRef('');
  useEffect(() => {
    if (!source || sourceKeyRef.current === sourceKey) return;
    sourceKeyRef.current = sourceKey;
    setView((prev) =>
      reduceGraphView(prev, { type: 'HydrateReveal', source }, source),
    );
  }, [source, sourceKey]);

  const dispatch = useCallback(
    (cmd: GraphCommand) => {
      if (!source && cmd.type !== 'SetMode') return;
      setView((prev) => {
        if (cmd.type === 'Jump' && source) {
          const allowed = allowedIds(source, prev.policy);
          if (allowed && !allowed.has(cmd.id)) {
            const node = source.featureById.get(cmd.id);
            const kind = node ? resolveNodeKind(node) : null;
            const canFocus =
              kind === 'module' ||
              kind === 'page' ||
              isPageId(cmd.id) ||
              source.mentions.some((m) => m.id === cmd.id);
            if (!canFocus) {
              setError('目标在当前聚焦范围外，请先取消聚焦');
              return {
                ...prev,
                selection: { ...prev.selection, menu: null },
              };
            }
          }
        }
        const src = source ?? buildEmptySource();
        return reduceGraphView(prev, cmd, src);
      });
    },
    [source],
  );

  const scene = useMemo(() => {
    if (!source) {
      return {
        nodes: [] as ReturnType<typeof deriveScene>['nodes'],
        edges: [] as ReturnType<typeof deriveScene>['edges'],
        upstreamIds: new Set<string>(),
        downstreamIds: new Set<string>(),
      };
    }
    return deriveScene(
      source,
      view.policy,
      view.reveal,
      view.selection,
    );
  }, [source, view]);

  const g6Data = useMemo((): GraphData => {
    return {
      nodes: scene.nodes.map((n) => ({
        id: n.id,
        cluster: n.cluster,
        data: { ...n } as Record<string, unknown>,
      })),
      edges: scene.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        data: { rel: e.rel, touchesHighlight: e.touchesHighlight },
        style: {
          stroke: REL_COLOR[e.rel],
          lineWidth: e.lineWidth,
          opacity: e.opacity,
          endArrow: true,
          labelText: e.showLabel ? REL_LABEL[e.rel] : '',
          labelFill: REL_COLOR[e.rel],
          labelFontSize: 10,
          labelBackground: true,
          labelBackgroundFill: '#fff',
          labelBackgroundOpacity: 0.92,
          labelPadding: [1, 3],
        },
      })),
    };
  }, [scene]);

  const structureKey = useMemo(
    () => scene.nodes.map((n) => n.id).sort().join('|'),
    [scene.nodes],
  );
  structureKeyRef.current = structureKey;

  const g6DataRef = useRef(g6Data);
  g6DataRef.current = g6Data;

  const menuOpenRef = useRef(false);
  menuOpenRef.current = Boolean(view.selection.menu);
  handlersRef.current = {
    onSelect: (id) => dispatch({ type: 'Select', id }),
    onExpand: (id) => dispatch({ type: 'Expand', id }),
    onContextMenu: (id, x, y) => {
      menuCloseGuardUntilRef.current = Date.now() + 450;
      dispatch({ type: 'OpenMenu', id, x, y });
    },
    onClear: () => {
      if (Date.now() < menuCloseGuardUntilRef.current) return;
      if (menuOpenRef.current) {
        dispatch({ type: 'CloseMenu' });
        return;
      }
      dispatch({ type: 'Select', id: null });
    },
  };

  useEffect(() => {
    const menu = view.selection.menu;
    if (!menu) return;
    function onPointerDown(e: PointerEvent) {
      if (Date.now() < menuCloseGuardUntilRef.current) return;
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (menuPanelRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('.pm-graph-node-menu')
      ) {
        return;
      }
      dispatch({ type: 'CloseMenu' });
    }
    const timer = window.setTimeout(() => {
      document.addEventListener('pointerdown', onPointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [view.selection.menu, dispatch]);

  const hasGraph = Boolean(source && source.features.length > 0);
  const canMountGraph = dataReady && hasGraph;
  const hasVisibleNodes = scene.nodes.length > 0;

  useEffect(() => {
    if (!canMountGraph) return;
    const el = containerRef.current;
    if (!el) return;

    const bootData = seedClusterPositions(g6DataRef.current);
    const graphInstance = new Graph({
      container: el,
      autoFit: 'view',
      padding: 32,
      animation: false,
      data: bootData,
      layout: {
        type: 'd3-force',
        preventOverlap: true,
        nodeSize: 56,
        nodeSpacing: 28,
        link: {
          distance: (edge: { data?: { rel?: string } }) =>
            edge.data?.rel === 'contains' ? 140 : 220,
          strength: (edge: { data?: { rel?: string } }) =>
            edge.data?.rel === 'contains' ? 0.35 : 0.08,
          iterations: 2,
        },
        collide: { radius: 72, strength: 1, iterations: 8 },
        manyBody: { strength: -1200, distanceMin: 48, distanceMax: 1100 },
        center: { strength: 0.015 },
        clustering: true,
        clusterBy: 'cluster',
        clusterNodeStrength: -220,
        clusterEdgeDistance: 280,
        clusterFociStrength: 0.14,
        clusterNodeSize: 48,
        alphaDecay: 0.02,
        velocityDecay: 0.38,
      },
      node: {
        style: {
          size: (d: NodeData) => {
            const kind = sceneNode(d)?.kind;
            if (kind === 'module') return 46;
            if (kind === 'page') return 28;
            return 34;
          },
          fill: (d: NodeData) => {
            const data = sceneNode(d);
            const visual = data?.visual ?? 'normal';
            if (visual === 'selected') return '#0958d9';
            if (visual === 'path') return '#fa8c16';
            if (data?.kind === 'module') return '#1677ff';
            if (data?.kind === 'page') return '#13c2c2';
            return '#69b1ff';
          },
          stroke: (d: NodeData) => {
            const data = sceneNode(d);
            const visual = data?.visual ?? 'normal';
            if (visual === 'selected') return '#003eb3';
            if (visual === 'path') return '#d46b08';
            if (data?.needsReview) return '#fa8c16';
            return '#ffffff';
          },
          lineWidth: (d: NodeData) => {
            const data = sceneNode(d);
            const visual = data?.visual;
            if (visual === 'selected' || visual === 'path') return 3;
            if (data?.needsReview) return 3;
            return 2;
          },
          opacity: (d: NodeData) =>
            sceneNode(d)?.visual === 'dim' ? 0.22 : 1,
          labelText: (d: NodeData) => {
            const data = sceneNode(d);
            const title = data?.title ?? '';
            const mark = data?.canExpand ? ' ⊕' : '';
            return title.length > 10
              ? `${title.slice(0, 10)}…${mark}`
              : `${title}${mark}`;
          },
          labelPlacement: 'bottom',
          labelOffsetY: 6,
          labelFontSize: 11,
          labelFontWeight: (d: NodeData) =>
            sceneNode(d)?.kind === 'module' ? 700 : 500,
          labelFill: '#1f2937',
          labelOpacity: (d: NodeData) =>
            sceneNode(d)?.visual === 'dim' ? 0.25 : 1,
          labelBackground: true,
          labelBackgroundFill: '#ffffff',
          labelBackgroundOpacity: 0.88,
          labelPadding: [2, 4],
          cursor: 'grab',
        },
      },
      edge: { style: { curve: false } },
      behaviors: [
        {
          type: 'drag-canvas',
          key: 'drag-canvas',
          enable: (event: { targetType?: string }) =>
            event.targetType === 'canvas',
        },
        'zoom-canvas',
        {
          type: 'drag-element',
          key: 'drag-node',
          dropEffect: 'none',
          shadow: false,
          animation: false,
        },
      ],
    });

    graphInstance.on('node:click', (evt: IElementEvent) => {
      const id = String(evt.target.id);
      if (clickTimerRef.current != null) {
        window.clearTimeout(clickTimerRef.current);
      }
      clickTimerRef.current = window.setTimeout(() => {
        clickTimerRef.current = null;
        handlersRef.current.onSelect(id);
      }, CLICK_DELAY_MS);
    });

    graphInstance.on('node:dblclick', (evt: IElementEvent) => {
      if (clickTimerRef.current != null) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      handlersRef.current.onExpand(String(evt.target.id));
    });

    graphInstance.on(NodeEvent.CONTEXT_MENU, (evt: IElementEvent) => {
      if (clickTimerRef.current != null) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      evt.preventDefault?.();
      const native = eventNativeMouse(evt);
      native?.preventDefault();
      native?.stopPropagation();
      const { x, y } = eventClientXY(evt, el);
      handlersRef.current.onContextMenu(String(evt.target.id), x, y);
    });

    const blockBrowserMenu = (e: MouseEvent) => e.preventDefault();
    el.addEventListener('contextmenu', blockBrowserMenu);

    graphInstance.on('canvas:click', () => {
      if (clickTimerRef.current != null) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      handlersRef.current.onClear();
    });

    graphRef.current = graphInstance;
    appliedStructureRef.current = structureKeyRef.current;
    void (async () => {
      await graphInstance.render();
      if (!graphInstance.destroyed) {
        graphInstance.stopLayout();
        graphInstance.setOptions({ layout: undefined });
      }
    })();

    const ro = new ResizeObserver(() => {
      if (resizeTimerRef.current != null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        const g = graphRef.current;
        if (!g || g.destroyed) return;
        void g.resize();
      }, 120);
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      el.removeEventListener('contextmenu', blockBrowserMenu);
      if (resizeTimerRef.current != null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      appliedStructureRef.current = null;
      graphInstance.destroy();
      graphRef.current = null;
    };
  }, [canMountGraph]);

  useEffect(() => {
    if (!canMountGraph) return;
    const g = graphRef.current;
    if (!g || g.destroyed) return;
    if (appliedStructureRef.current === structureKey) return;

    const data = g6DataRef.current;
    const prevPositions = new Map<string, { x: number; y: number }>();
    try {
      for (const n of g.getNodeData()) {
        const x = Number(n.style?.x);
        const y = Number(n.style?.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          prevPositions.set(n.id, { x, y });
        }
      }
    } catch {
      // ignore
    }

    const positioned: GraphData = {
      nodes: (data.nodes ?? []).map((n) => {
        const pos = prevPositions.get(n.id);
        if (!pos) return n;
        return {
          ...n,
          style: { ...(n.style ?? {}), x: pos.x, y: pos.y },
        };
      }),
      edges: data.edges,
    };
    const next = seedClusterPositions(positioned, true);
    appliedStructureRef.current = structureKey;
    void (async () => {
      await g.setData(next);
      await g.render();
      if (prevPositions.size === 0) await g.fitView();
    })();
  }, [structureKey, canMountGraph]);

  const highlightKey = `${view.selection.selectedId ?? ''}:${view.policy.highlightScope}`;
  const reviewStyleKey = useMemo(
    () =>
      scene.nodes
        .map((n) => `${n.id}:${n.needsReview}:${n.reviewStatus}:${n.visual}`)
        .join('|'),
    [scene.nodes],
  );
  const lastStructureForStyleRef = useRef(structureKey);
  useEffect(() => {
    if (!canMountGraph) return;
    const g = graphRef.current;
    if (!g || g.destroyed) return;
    if (lastStructureForStyleRef.current !== structureKey) {
      lastStructureForStyleRef.current = structureKey;
      return;
    }
    const data = g6DataRef.current;
    const nodeUpdates = (data.nodes ?? []).map((n) => ({
      id: n.id,
      data: n.data,
    }));
    const edgeUpdates = (data.edges ?? []).map((e) => ({
      id: e.id!,
      data: e.data,
      style: e.style,
    }));
    void (async () => {
      if (nodeUpdates.length) await g.updateNodeData(nodeUpdates);
      if (edgeUpdates.length) await g.updateEdgeData(edgeUpdates);
      await g.draw();
    })();
  }, [
    highlightKey,
    reviewStyleKey,
    canMountGraph,
    structureKey,
    view.selection.selectedId,
  ]);

  const { policy, selection } = view;
  const focus = policy.focus;
  const layers = policy.layers;

  function applyDraft(next: KnowledgeGraphDraft) {
    setDraft(next);
    if (
      selection.selectedId &&
      !next.graph.nodes.some((n) => n.id === selection.selectedId)
    ) {
      dispatch({ type: 'Select', id: null });
    }
  }

  function openAddRootModule() {
    let title = '';
    let summary = '';
    Modal.confirm({
      title: '新增模块',
      content: (
        <Space direction="vertical" className="w-full mt-12px">
          <Input
            placeholder="模块标题"
            onChange={(e) => {
              title = e.target.value;
            }}
          />
          <Input.TextArea
            placeholder="摘要（可选）"
            rows={3}
            onChange={(e) => {
              summary = e.target.value;
            }}
          />
        </Space>
      ),
      onOk: async () => {
        if (!title.trim()) {
          antMessage.warning('请填写标题');
          throw new Error('title');
        }
        setEditBusy(true);
        try {
          const next = await createKnowledgeDraftNode(system.id, {
            kind: 'module',
            title: title.trim(),
            summary: summary.trim() || undefined,
          });
          applyDraft(next);
          antMessage.success('已新增模块');
        } catch (err) {
          antMessage.error(err instanceof Error ? err.message : String(err));
          throw err;
        } finally {
          setEditBusy(false);
        }
      },
    });
  }
  const selectedId = selection.selectedId;
  const menu = selection.menu;

  const selectedFeature = source?.featureById.get(selectedId ?? '');
  const selectedMention =
    selectedId && isPageId(selectedId)
      ? source?.mentions.find((m) => m.id === selectedId)
      : undefined;
  const selectedKind = selectedFeature
    ? resolveNodeKind(selectedFeature)
    : selectedMention
      ? 'page'
      : null;
  const selectedPage =
    selectedKind === 'page' ? selectedFeature : undefined;
  const selectedModuleOrFeature =
    selectedFeature && selectedKind !== 'page' ? selectedFeature : undefined;

  const focusAllowed = source ? allowedIds(source, policy) : null;
  const childIds =
    selectedId && source
      ? [...(source.containsChildren.get(selectedId) ?? [])].filter((id) => {
          if (focusAllowed && !focusAllowed.has(id)) return false;
          return true;
        })
      : [];
  const visibleChildIds = childIds.filter((id) => {
    if (!source) return false;
    const n = source.featureById.get(id);
    if (n) {
      const k = resolveNodeKind(n);
      if (k === 'module') return layers.module;
      if (k === 'page') return layers.page;
      return layers.feature;
    }
    return isPageId(id) && layers.page;
  });
  const childCount = visibleChildIds.length;
  const shownCount = visibleChildIds.filter((id) =>
    view.reveal.ids.has(id),
  ).length;
  const canExpand = Boolean(selectedId) && shownCount < childCount;

  const focusEdges = useMemo(() => {
    if (!source || !selectedId) return [];
    return source.edges
      .filter((e) => e.from === selectedId || e.to === selectedId)
      .map((e) => {
        const outbound = e.from === selectedId;
        const peerId = outbound ? e.to : e.from;
        return {
          id: e.id,
          rel: e.rel,
          direction: (outbound ? 'out' : 'in') as 'out' | 'in',
          peerId,
          peerTitle: resolveTitle(source, peerId),
          reviewStatus: e.reviewStatus,
          outOfScope: Boolean(focusAllowed && !focusAllowed.has(peerId)),
        };
      });
  }, [source, selectedId, focusAllowed]);

  const focusTitle =
    focus && source ? resolveTitle(source, focus.id) : null;

  function setLayer(key: keyof LayerVisibility, on: boolean) {
    dispatch({ type: 'SetLayer', key, on });
  }

  function toggleFocus(kind: 'module' | 'page', id: string) {
    if (focus?.kind === kind && focus.id === id) {
      dispatch({ type: 'ClearFocus' });
      return;
    }
    dispatch({ type: 'Focus', focus: { kind, id } });
  }

  function fitCanvas() {
    const g = graphRef.current;
    if (!g || g.destroyed) return;
    void g.fitView();
  }

  function fitToNode(id: string) {
    dispatch({ type: 'FitNode', id });
    window.setTimeout(() => {
      const g = graphRef.current;
      if (!g || g.destroyed) return;
      void g.focusElement(id, { duration: 200 });
    }, 80);
  }

  function jumpTo(id: string) {
    dispatch({ type: 'Jump', id });
    window.setTimeout(() => {
      const g = graphRef.current;
      if (!g || g.destroyed) return;
      void g.focusElement(id, { duration: 200 });
    }, 120);
  }

  const menuNode = menu && source ? source.featureById.get(menu.id) : undefined;
  const menuMention =
    menu && source ? source.mentions.find((m) => m.id === menu.id) : undefined;
  const menuKind = menuNode
    ? resolveNodeKind(menuNode)
    : menuMention
      ? 'page'
      : null;
  const menuChildCount =
    menu && source
      ? [...(source.containsChildren.get(menu.id) ?? [])].filter((id) => {
          if (focusAllowed && !focusAllowed.has(id)) return false;
          return true;
        }).length
      : 0;

  function layerLabel(on: boolean, text: string) {
    return (
      <span className="inline-flex items-center gap-6px">
        {on ? <CheckOutlined /> : <BorderOutlined />}
        {text}
      </span>
    );
  }

  const nodeMenuItems: MenuProps['items'] = menu
    ? [
        ...(menuKind === 'module'
          ? [
              {
                key: 'focus-module',
                icon: <AimOutlined />,
                label:
                  focus?.kind === 'module' && focus.id === menu.id
                    ? '取消仅看此模块'
                    : '仅看此模块',
              },
            ]
          : []),
        ...(menuKind === 'page'
          ? [
              {
                key: 'focus-page',
                icon: <AimOutlined />,
                label:
                  focus?.kind === 'page' && focus.id === menu.id
                    ? '取消仅看此页'
                    : '仅看此页',
              },
            ]
          : []),
        {
          key: 'expand',
          icon: <ExpandAltOutlined />,
          label: '展开子节点',
          disabled: menuChildCount === 0,
        },
        {
          key: 'fit',
          icon: <CompressOutlined />,
          label: '定位到此节点',
        },
        ...(policy.mode === 'draft' && menuNode
          ? [
              { type: 'divider' as const },
              menuNode.reviewStatus === 'accepted'
                ? {
                    key: 'reopen',
                    icon: <RollbackOutlined />,
                    label: '改回待审',
                  }
                : {
                    key: 'accept',
                    icon: <CheckOutlined />,
                    label: '无问题',
                  },
              {
                key: 'reject',
                icon: <CloseOutlined />,
                label: '拒绝',
                disabled: menuNode.reviewStatus === 'rejected',
              },
              ...(menuKind === 'module' || menuKind === 'page'
                ? [
                    {
                      key: 'add-child',
                      icon: <PlusOutlined />,
                      label: '加子节点',
                    },
                  ]
                : []),
              {
                key: 'delete',
                icon: <DeleteOutlined />,
                label: '删除节点',
                danger: true,
              },
            ]
          : []),
        { type: 'divider' as const },
        {
          key: 'hl-up',
          label: layerLabel(policy.highlightScope === 'upstream', '高亮上游'),
        },
        {
          key: 'hl-both',
          label: layerLabel(policy.highlightScope === 'both', '高亮上+下游'),
        },
        ...(focus
          ? [
              {
                key: 'clear-focus',
                icon: <RollbackOutlined />,
                label: '取消聚焦',
              },
            ]
          : []),
      ]
    : [];

  function onNodeMenuClick(info: { key: string }) {
    if (!menu) return;
    const id = menu.id;
    if (info.key === 'focus-module') {
      toggleFocus('module', id);
      return;
    }
    if (info.key === 'focus-page') {
      toggleFocus('page', id);
      return;
    }
    if (info.key === 'expand') {
      dispatch({ type: 'Expand', id });
      return;
    }
    if (info.key === 'fit') {
      fitToNode(id);
      return;
    }
    if (
      info.key === 'accept' ||
      info.key === 'reject' ||
      info.key === 'reopen'
    ) {
      const status =
        info.key === 'accept'
          ? 'accepted'
          : info.key === 'reject'
            ? 'rejected'
            : 'pending';
      setEditBusy(true);
      void quickReviewNode(system.id, id, status)
        .then((next) => {
          applyDraft(next);
          antMessage.success(
            status === 'accepted'
              ? '已标记无问题'
              : status === 'rejected'
                ? '已拒绝'
                : '已改回待审',
          );
        })
        .catch((err) =>
          antMessage.error(err instanceof Error ? err.message : String(err)),
        )
        .finally(() => setEditBusy(false));
      dispatch({ type: 'CloseMenu' });
      return;
    }
    if (info.key === 'add-child' && menuNode) {
      dispatch({ type: 'CloseMenu' });
      const kind = menuKind === 'module' ? 'page' : 'feature';
      let title = '';
      Modal.confirm({
        title: `在「${menuNode.title}」下加${kind === 'page' ? '页面' : '功能'}`,
        content: (
          <Input
            className="mt-12px"
            placeholder="标题"
            onChange={(e) => {
              title = e.target.value;
            }}
          />
        ),
        onOk: async () => {
          if (!title.trim()) {
            antMessage.warning('请填写标题');
            throw new Error('title');
          }
          setEditBusy(true);
          try {
            const next = await createKnowledgeDraftNode(system.id, {
              kind,
              title: title.trim(),
              parentId: menuNode.id,
            });
            applyDraft(next);
            antMessage.success('已新增');
          } finally {
            setEditBusy(false);
          }
        },
      });
      return;
    }
    if (info.key === 'delete' && menuNode) {
      dispatch({ type: 'CloseMenu' });
      Modal.confirm({
        title: `删除「${menuNode.title}」？`,
        okType: 'danger',
        onOk: async () => {
          setEditBusy(true);
          try {
            const next = await deleteKnowledgeDraftNode(system.id, menuNode.id);
            applyDraft(next);
            antMessage.success('已删除');
          } finally {
            setEditBusy(false);
          }
        },
      });
      return;
    }
    if (info.key === 'hl-up') {
      dispatch({ type: 'SetHighlightScope', scope: 'upstream' });
      dispatch({ type: 'FitNode', id });
      return;
    }
    if (info.key === 'hl-both') {
      dispatch({ type: 'SetHighlightScope', scope: 'both' });
      dispatch({ type: 'FitNode', id });
      return;
    }
    if (info.key === 'clear-focus') {
      dispatch({ type: 'ClearFocus' });
    }
  }

  const menuWidth = 220;
  const menuHeight = 320;
  const menuLeft = menu
    ? menu.x + menuWidth > window.innerWidth - 8
      ? Math.max(8, menu.x - menuWidth)
      : Math.max(8, Math.min(menu.x, window.innerWidth - menuWidth - 8))
    : 0;
  const menuTop = menu
    ? menu.y + menuHeight > window.innerHeight - 8
      ? Math.max(8, menu.y - menuHeight)
      : Math.max(8, Math.min(menu.y, window.innerHeight - menuHeight - 8))
    : 0;

  return (
    <div className="page-fill w-full">
      <div className="mb-10px shrink-0 flex flex-wrap items-center justify-between gap-10px">
        <div className="min-w-0">
          <Typography.Title level={4} className="mb-2px! mt-0!">
            图谱 <Tag color="blue">{system.name}</Tag>
          </Typography.Title>
          <Typography.Text type="secondary" className="text-13px">
            日常主路径是文档「例外→发布」；本页为逃生舱。橙边=例外候选；面板可改结构/校对来源。
          </Typography.Text>
        </div>
        <Space wrap size={8}>
          <Segmented
            value={policy.mode}
            onChange={(v) =>
              dispatch({ type: 'SetMode', mode: v as 'draft' | 'published' })
            }
            options={[
              { label: '草稿', value: 'draft' },
              { label: '已发布', value: 'published' },
            ]}
          />
          <Checkbox
            checked={layers.module}
            onChange={(e) => setLayer('module', e.target.checked)}
          >
            模块
          </Checkbox>
          <Checkbox
            checked={layers.page}
            onChange={(e) => setLayer('page', e.target.checked)}
          >
            页面
          </Checkbox>
          <Checkbox
            checked={layers.feature}
            onChange={(e) => setLayer('feature', e.target.checked)}
          >
            功能
          </Checkbox>
          {policy.mode === 'draft' ? (
            <Checkbox
              checked={policy.needsReviewOnly}
              onChange={(e) =>
                dispatch({
                  type: 'SetNeedsReviewOnly',
                  on: e.target.checked,
                })
              }
            >
              仅需核对
            </Checkbox>
          ) : null}
          {policy.mode === 'draft' ? (
            <Button
              icon={<PlusOutlined />}
              disabled={editBusy || !draft}
              onClick={openAddRootModule}
            >
              加模块
            </Button>
          ) : null}
          <Button
            icon={<NodeExpandOutlined />}
            onClick={() => dispatch({ type: 'ExpandAll' })}
          >
            展开全部
          </Button>
          <Button
            icon={<NodeCollapseOutlined />}
            onClick={() => dispatch({ type: 'CollapseAll' })}
          >
            收起全部
          </Button>
          <Button icon={<CompressOutlined />} onClick={fitCanvas}>
            适应画布
          </Button>
          <Button
            icon={<RollbackOutlined />}
            disabled={!focus}
            onClick={() => dispatch({ type: 'ClearFocus' })}
          >
            取消聚焦
          </Button>
          <Button
            icon={<ReloadOutlined />}
            onClick={() => dispatch({ type: 'ResetView' })}
          >
            重置视图
          </Button>
        </Space>
      </div>

      {focus && focusTitle ? (
        <Alert
          className="mb-10px shrink-0"
          type="info"
          showIcon
          message={
            <Space wrap>
              <span>
                当前仅看{focus.kind === 'module' ? '模块' : '页面'}：
                <Typography.Text strong>{focusTitle}</Typography.Text>
                （可展开子节点或点「展开全部」）
              </span>
              <Button
                size="small"
                type="link"
                onClick={() => dispatch({ type: 'ClearFocus' })}
              >
                取消聚焦
              </Button>
            </Space>
          }
        />
      ) : null}

      {menu ? (
        <div
          ref={menuPanelRef}
          className="fixed z-1050 min-w-220px rounded-6px bg-white shadow-lg border border-solid border-#f0f0f0"
          style={{ left: menuLeft, top: menuTop }}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <Menu
            className="pm-graph-node-menu"
            selectable={false}
            items={nodeMenuItems}
            onClick={onNodeMenuClick}
            style={{ border: 'none', width: menuWidth }}
          />
        </div>
      ) : null}

      {error ? (
        <Alert
          className="mb-10px shrink-0"
          type="error"
          showIcon
          message={error}
          closable
          onClose={() => setError(null)}
        />
      ) : null}

      {source?.legacyFlat && hasGraph ? (
        <Alert
          className="mb-10px shrink-0"
          type="warning"
          showIcon
          message="草稿为旧扁平模型，请重抽"
        />
      ) : null}

      {!dataReady ? (
        <Card className="flex-1 min-h-0">
          <div className="py-48px flex justify-center">
            <Spin tip="加载图谱…" />
          </div>
        </Card>
      ) : !hasGraph ? (
        <Card className="flex-1 min-h-0">
          <Empty description="暂无图谱数据。请先在「文档」上传并抽取。" />
        </Card>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col xl:flex-row gap-12px">
          <Card
            className="flex-1 min-h-240px xl:min-h-0 min-w-0 h-full"
            styles={{
              body: {
                padding: 0,
                flex: 1,
                minHeight: 0,
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
              },
            }}
          >
            <div className="relative flex-1 min-h-0 w-full bg-#f5f7fa">
              <div ref={containerRef} className="absolute inset-0" />
              {canMountGraph && !hasVisibleNodes ? (
                <div className="absolute inset-0 z-10 flex items-center justify-center bg-#f5f7fa/92">
                  <Empty description="当前层级或聚焦下无可见节点，可调整顶栏勾选或取消聚焦" />
                </div>
              ) : null}
            </div>
          </Card>

          <Card
            className="w-full xl:w-320px shrink-0 max-h-[40vh] xl:max-h-none xl:h-full min-h-0"
            size="small"
            styles={{
              body: {
                height: 'calc(100% - 48px)',
                overflowY: 'auto',
                paddingTop: 12,
              },
            }}
            title={
              selectedPage || selectedMention ? (
                <Space>
                  <ApartmentOutlined />
                  {selectedPage?.title ?? selectedMention?.label}
                </Space>
              ) : selectedModuleOrFeature ? (
                <Space>
                  <ApartmentOutlined />
                  {selectedModuleOrFeature.title}
                </Space>
              ) : (
                '结构说明'
              )
            }
          >
            {selectedPage ? (
              policy.mode === 'draft' && draft ? (
                <Space direction="vertical" className="w-full" size={12}>
                  <Button
                    icon={<AimOutlined />}
                    type={
                      focus?.kind === 'page' && focus.id === selectedPage.id
                        ? 'primary'
                        : 'default'
                    }
                    onClick={() => toggleFocus('page', selectedPage.id)}
                  >
                    {focus?.kind === 'page' && focus.id === selectedPage.id
                      ? '取消仅看此页'
                      : '仅看此页'}
                  </Button>
                  <GraphDraftNodePanel
                    platformId={system.id}
                    draft={draft}
                    node={selectedPage}
                    docs={docs}
                    busy={editBusy}
                    onBusy={setEditBusy}
                    onDraft={applyDraft}
                  />
                  {canExpand ? (
                    <Button
                      type="primary"
                      icon={<ExpandAltOutlined />}
                      onClick={() =>
                        dispatch({ type: 'Expand', id: selectedPage.id })
                      }
                    >
                      展开剩余子节点（{childCount - shownCount}）
                    </Button>
                  ) : null}
                  <FocusEdgeList
                    rows={focusEdges}
                    mode={policy.mode}
                    onJump={jumpTo}
                  />
                </Space>
              ) : (
                <SidebarDetail
                  code={selectedPage.featureId}
                  kindTag={<Tag color="cyan">页面</Tag>}
                  priority={selectedPage.priority}
                  reviewStatus={selectedPage.reviewStatus}
                  summary={selectedPage.summary}
                  routes={selectedPage.routes}
                  focusActive={
                    focus?.kind === 'page' && focus.id === selectedPage.id
                  }
                  focusLabel="仅看此页"
                  onToggleFocus={() => toggleFocus('page', selectedPage.id)}
                  canExpand={canExpand}
                  expandRemain={childCount - shownCount}
                  onExpand={() =>
                    dispatch({ type: 'Expand', id: selectedPage.id })
                  }
                  focusEdges={focusEdges}
                  mode={policy.mode}
                  upstreamIds={[...scene.upstreamIds].filter(
                    (id) => id !== selectedPage.id,
                  )}
                  downstreamIds={[...scene.downstreamIds].filter(
                    (id) => id !== selectedPage.id,
                  )}
                  titleOf={(id) => (source ? resolveTitle(source, id) : id)}
                  onJump={jumpTo}
                  focusAllowedIds={focusAllowed}
                />
              )
            ) : selectedMention ? (
              <SidebarDetail
                code={selectedMention.id}
                kindTag={<Tag color="cyan">页面提及</Tag>}
                priority={selectedMention.priority}
                reviewStatus={selectedMention.reviewStatus}
                summary={
                  selectedMention.hintedPath
                    ? `路径提示： ${selectedMention.hintedPath}`
                    : undefined
                }
                focusActive={
                  focus?.kind === 'page' && focus.id === selectedMention.id
                }
                focusLabel="仅看此页"
                onToggleFocus={() => toggleFocus('page', selectedMention.id)}
                canExpand={canExpand}
                expandRemain={childCount - shownCount}
                onExpand={() =>
                  dispatch({ type: 'Expand', id: selectedMention.id })
                }
                focusEdges={focusEdges}
                mode={policy.mode}
                upstreamIds={[...scene.upstreamIds].filter(
                  (id) => id !== selectedMention.id,
                )}
                downstreamIds={[...scene.downstreamIds].filter(
                  (id) => id !== selectedMention.id,
                )}
                titleOf={(id) => (source ? resolveTitle(source, id) : id)}
                onJump={jumpTo}
                focusAllowedIds={focusAllowed}
              />
            ) : !selectedModuleOrFeature ? (
              <Space direction="vertical" size={10}>
                <Typography.Paragraph className="mb-0! text-13px!">
                  <Tag color="blue">模块</Tag>
                  <Tag color="cyan">页面</Tag>
                  <Tag color="processing">功能</Tag>
                  顶栏勾选控制层级；右键节点可聚焦与高亮。
                </Typography.Paragraph>
                <Typography.Text type="secondary" className="text-12px!">
                  {focus
                    ? `聚焦 ${focus.kind === 'module' ? '模块' : '页面'} · `
                    : '全站 · '}
                  可见 {scene.nodes.length} 节点
                </Typography.Text>
              </Space>
            ) : (
              <Space direction="vertical" className="w-full" size={12}>
                {selectedKind === 'module' ? (
                  <Button
                    icon={<AimOutlined />}
                    type={
                      focus?.kind === 'module' &&
                      focus.id === selectedModuleOrFeature.id
                        ? 'primary'
                        : 'default'
                    }
                    onClick={() =>
                      toggleFocus('module', selectedModuleOrFeature.id)
                    }
                  >
                    {focus?.kind === 'module' &&
                    focus.id === selectedModuleOrFeature.id
                      ? '取消仅看此模块'
                      : '仅看此模块'}
                  </Button>
                ) : null}
                {policy.mode === 'draft' && draft ? (
                  <GraphDraftNodePanel
                    platformId={system.id}
                    draft={draft}
                    node={selectedModuleOrFeature}
                    docs={docs}
                    busy={editBusy}
                    onBusy={setEditBusy}
                    onDraft={applyDraft}
                  />
                ) : (
                  <>
                    <Typography.Text code>
                      {selectedModuleOrFeature.featureId}
                    </Typography.Text>
                    <Space wrap>
                      <Tag
                        color={
                          selectedKind === 'module' ? 'blue' : 'processing'
                        }
                      >
                        {selectedKind === 'module' ? '模块' : '功能'}
                      </Tag>
                      <Tag>{selectedModuleOrFeature.priority}</Tag>
                      <Tag>
                        {reviewLabel(selectedModuleOrFeature.reviewStatus)}
                      </Tag>
                    </Space>
                    {selectedModuleOrFeature.summary ? (
                      <Typography.Paragraph className="mb-0! text-13px!">
                        {selectedModuleOrFeature.summary}
                      </Typography.Paragraph>
                    ) : null}
                  </>
                )}
                {canExpand ? (
                  <Button
                    type="primary"
                    icon={<ExpandAltOutlined />}
                    onClick={() =>
                      dispatch({
                        type: 'Expand',
                        id: selectedModuleOrFeature.id,
                      })
                    }
                  >
                    展开剩余子节点（{childCount - shownCount}）
                  </Button>
                ) : childCount > 0 ? (
                  <Tag color="blue">子节点已全部展开（{childCount}）</Tag>
                ) : (
                  <Typography.Text type="secondary">
                    无「包含」子节点
                  </Typography.Text>
                )}
                <FocusEdgeList
                  rows={focusEdges}
                  mode={policy.mode}
                  onJump={jumpTo}
                />
                <RelationList
                  title={`上游 / 前置（${Math.max(scene.upstreamIds.size - 1, 0)}）`}
                  ids={[...scene.upstreamIds].filter(
                    (id) => id !== selectedModuleOrFeature.id,
                  )}
                  titleOf={(id) => (source ? resolveTitle(source, id) : id)}
                  empty="暂无 depends_on / prerequisite / 所属父级"
                  onJump={jumpTo}
                  focusAllowedIds={focusAllowed}
                />
                <RelationList
                  title={`下游（${Math.max(scene.downstreamIds.size - 1, 0)}）`}
                  ids={[...scene.downstreamIds].filter(
                    (id) => id !== selectedModuleOrFeature.id,
                  )}
                  titleOf={(id) => (source ? resolveTitle(source, id) : id)}
                  empty="暂无被依赖 / 子包含"
                  onJump={jumpTo}
                  focusAllowedIds={focusAllowed}
                />
              </Space>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

function buildEmptySource(): GraphSource {
  return buildSource([], [], [], 'draft');
}

function sceneNode(node: NodeData): SceneNode | undefined {
  return node.data as SceneNode | undefined;
}

function SidebarDetail({
  code,
  kindTag,
  priority,
  reviewStatus,
  summary,
  routes,
  focusActive,
  focusLabel,
  onToggleFocus,
  canExpand,
  expandRemain,
  onExpand,
  focusEdges,
  mode,
  upstreamIds,
  downstreamIds,
  titleOf,
  onJump,
  focusAllowedIds,
}: {
  code: string;
  kindTag: ReactNode;
  priority: string;
  reviewStatus: string;
  summary?: string;
  routes?: { hintedPath: string }[];
  focusActive: boolean;
  focusLabel: string;
  onToggleFocus: () => void;
  canExpand: boolean;
  expandRemain: number;
  onExpand: () => void;
  focusEdges: {
    id: string;
    rel: keyof typeof REL_LABEL;
    direction: 'out' | 'in';
    peerId: string;
    peerTitle: string;
    reviewStatus?: string;
    outOfScope?: boolean;
  }[];
  mode: 'draft' | 'published';
  upstreamIds: string[];
  downstreamIds: string[];
  titleOf: (id: string) => string;
  onJump: (id: string) => void;
  focusAllowedIds: Set<string> | null;
}) {
  return (
    <Space direction="vertical" className="w-full" size={12}>
      <Typography.Text code>{code}</Typography.Text>
      <Space wrap>
        {kindTag}
        <Tag>{priority}</Tag>
        <Tag>{reviewLabel(reviewStatus)}</Tag>
      </Space>
      <Button
        icon={<AimOutlined />}
        type={focusActive ? 'primary' : 'default'}
        onClick={onToggleFocus}
      >
        {focusActive ? `取消${focusLabel}` : focusLabel}
      </Button>
      {summary ? (
        <Typography.Paragraph className="mb-0! text-13px!">
          {summary}
        </Typography.Paragraph>
      ) : null}
      {(routes?.length ?? 0) > 0 ? (
        <div>
          <Typography.Text strong>路径提示</Typography.Text>
          <ul className="mt-8px mb-0 pl-18px text-13px">
            {routes!.map((r, i) => (
              <li key={`${r.hintedPath}-${i}`} className="mb-4px">
                <Typography.Text code>{r.hintedPath}</Typography.Text>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {canExpand ? (
        <Button type="primary" icon={<ExpandAltOutlined />} onClick={onExpand}>
          展开子节点（{expandRemain}）
        </Button>
      ) : null}
      <FocusEdgeList rows={focusEdges} mode={mode} onJump={onJump} />
      <RelationList
        title={`上游 / 前置（${upstreamIds.length}）`}
        ids={upstreamIds}
        titleOf={titleOf}
        empty="暂无所属父级 / 依赖"
        onJump={onJump}
        focusAllowedIds={focusAllowedIds}
      />
      <RelationList
        title={`下游（${downstreamIds.length}）`}
        ids={downstreamIds}
        titleOf={titleOf}
        empty="暂无子包含"
        onJump={onJump}
        focusAllowedIds={focusAllowedIds}
      />
    </Space>
  );
}

function FocusEdgeList({
  rows,
  mode,
  onJump,
}: {
  rows: {
    id: string;
    rel: keyof typeof REL_LABEL;
    direction: 'out' | 'in';
    peerId: string;
    peerTitle: string;
    reviewStatus?: string;
    outOfScope?: boolean;
  }[];
  mode: 'draft' | 'published';
  onJump: (id: string) => void;
}) {
  return (
    <div>
      <Typography.Text strong>相关边（{rows.length}）</Typography.Text>
      {rows.length === 0 ? (
        <Typography.Paragraph type="secondary" className="mt-6px! mb-0!">
          当前节点暂无关系边
        </Typography.Paragraph>
      ) : (
        <ul className="mt-8px mb-0 pl-18px text-13px">
          {rows.map((row) => (
            <li key={row.id} className="mb-6px">
              <Space size={4} wrap>
                <Tag>{row.direction === 'out' ? '出' : '入'}</Tag>
                <Tag>{REL_LABEL[row.rel] ?? row.rel}</Tag>
                {row.outOfScope ? <Tag>范围外</Tag> : null}
                {mode === 'draft' && row.reviewStatus ? (
                  <Tag>{reviewLabel(row.reviewStatus)}</Tag>
                ) : null}
                <button
                  type="button"
                  className={
                    row.outOfScope
                      ? 'bg-transparent border-0 p-0 text-#8c8c8c cursor-pointer text-left'
                      : 'bg-transparent border-0 p-0 text-#1677ff cursor-pointer text-left'
                  }
                  onClick={() => onJump(row.peerId)}
                >
                  {row.peerTitle}
                </button>
              </Space>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RelationList({
  title,
  ids,
  titleOf,
  empty,
  onJump,
  focusAllowedIds,
}: {
  title: string;
  ids: string[];
  titleOf: (id: string) => string;
  empty: string;
  onJump: (id: string) => void;
  focusAllowedIds: Set<string> | null;
}) {
  return (
    <div>
      <Typography.Text strong>{title}</Typography.Text>
      {ids.length === 0 ? (
        <Typography.Paragraph type="secondary" className="mt-6px! mb-0!">
          {empty}
        </Typography.Paragraph>
      ) : (
        <ul className="mt-8px mb-0 pl-18px text-13px">
          {ids.map((id) => {
            const outOfScope = Boolean(
              focusAllowedIds && !focusAllowedIds.has(id),
            );
            return (
              <li key={id} className="mb-4px">
                <Space size={4} wrap>
                  {outOfScope ? <Tag>范围外</Tag> : null}
                  <button
                    type="button"
                    className={
                      outOfScope
                        ? 'bg-transparent border-0 p-0 text-#8c8c8c cursor-pointer text-left'
                        : 'bg-transparent border-0 p-0 text-#1677ff cursor-pointer text-left'
                    }
                    onClick={() => onJump(id)}
                  >
                    {titleOf(id)}
                  </button>
                </Space>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function seedClusterPositions(
  data: GraphData,
  onlyMissing = false,
): GraphData {
  const nodes = data.nodes ?? [];
  if (nodes.length === 0) return data;

  function clusterOf(n: (typeof nodes)[number]): string {
    const top = (n as { cluster?: string }).cluster;
    return String(top ?? (n.data as SceneNode | undefined)?.cluster ?? n.id);
  }

  const clusterIndex = new Map<string, number>();
  const clusterMembers = new Map<string, string[]>();
  let nextIndex = 0;
  for (const n of nodes) {
    const cluster = clusterOf(n);
    if (!clusterIndex.has(cluster)) {
      clusterIndex.set(cluster, nextIndex);
      nextIndex += 1;
    }
    const list = clusterMembers.get(cluster) ?? [];
    list.push(n.id);
    clusterMembers.set(cluster, list);
  }
  const clusterCount = Math.max(clusterIndex.size, 1);
  const memberIndex = new Map<string, { i: number; n: number }>();
  for (const ids of clusterMembers.values()) {
    ids.forEach((id, i) => memberIndex.set(id, { i, n: ids.length }));
  }

  return {
    ...data,
    nodes: nodes.map((n) => {
      const existingX = Number(n.style?.x);
      const existingY = Number(n.style?.y);
      if (
        onlyMissing &&
        Number.isFinite(existingX) &&
        Number.isFinite(existingY)
      ) {
        return n;
      }
      const cluster = clusterOf(n);
      const idx = clusterIndex.get(cluster) ?? 0;
      const angle = (idx / clusterCount) * Math.PI * 2;
      const radius = 220 + idx * 36;
      const cx = Math.cos(angle) * radius;
      const cy = Math.sin(angle) * radius;
      const mem = memberIndex.get(n.id) ?? { i: 0, n: 1 };
      const localAngle =
        mem.n <= 1 ? 0 : (mem.i / mem.n) * Math.PI * 2 + angle;
      const localR = mem.n <= 1 ? 0 : 56 + mem.n * 8;
      return {
        ...n,
        style: {
          ...(n.style ?? {}),
          x: cx + Math.cos(localAngle) * localR,
          y: cy + Math.sin(localAngle) * localR,
        },
      };
    }),
  };
}

function eventNativeMouse(evt: IElementEvent): MouseEvent | undefined {
  const anyEvt = evt as unknown as {
    nativeEvent?: MouseEvent;
    originalEvent?: MouseEvent;
  };
  return anyEvt.nativeEvent ?? anyEvt.originalEvent;
}

function eventClientXY(
  evt: IElementEvent,
  fallbackEl?: HTMLElement | null,
): { x: number; y: number } {
  const anyEvt = evt as unknown as {
    client?: { x: number; y: number };
    clientX?: number;
    clientY?: number;
    nativeEvent?: MouseEvent;
    originalEvent?: MouseEvent;
  };
  if (anyEvt.client && Number.isFinite(anyEvt.client.x)) {
    return { x: anyEvt.client.x, y: anyEvt.client.y };
  }
  if (Number.isFinite(anyEvt.clientX) && Number.isFinite(anyEvt.clientY)) {
    return { x: Number(anyEvt.clientX), y: Number(anyEvt.clientY) };
  }
  const native = anyEvt.nativeEvent ?? anyEvt.originalEvent;
  if (native) return { x: native.clientX, y: native.clientY };
  if (fallbackEl) {
    const rect = fallbackEl.getBoundingClientRect();
    return { x: rect.left + 24, y: rect.top + 24 };
  }
  return { x: 12, y: 12 };
}
