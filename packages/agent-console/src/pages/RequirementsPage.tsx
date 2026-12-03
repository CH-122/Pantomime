import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Drawer,
  Empty,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Spin,
  Steps,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
  message as antMessage,
} from 'antd';
import {
  CheckOutlined,
  CloseOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  ExperimentOutlined,
  EyeOutlined,
  FileSearchOutlined,
  InboxOutlined,
  ReloadOutlined,
  SendOutlined,
} from '@ant-design/icons';
import type {
  KnowledgeDocumentMeta,
  KnowledgeDocumentRole,
  KnowledgeEvidence,
  KnowledgeFeatureEdgeRel,
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgeNodeKind,
  KnowledgePageMention,
  KnowledgePlanResult,
  KnowledgePriority,
  KnowledgeReviewStatus,
} from '@pantomime/agent-protocol';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  agentReviewKnowledge,
  batchReviewKnowledge,
  deleteKnowledgeDocument,
  getKnowledgeDocument,
  getKnowledgeDraft,
  knowledgeDocumentFileUrl,
  listKnowledgeDocuments,
  patchKnowledgeDocument,
  planKnowledge,
  publishKnowledge,
  reprocessKnowledgeDocument,
  reviewKnowledgeItems,
  trustNonP0Knowledge,
  uploadKnowledgeDocument,
  type KnowledgeDocumentDetail,
} from '../knowledgeApi';
import { documentPreviewPath } from '../navigation';
import { HighlightedText } from '../components/HighlightedText';
import {
  DocumentImpactDrawer,
  formatImpactSummaryTags,
} from './DocumentImpactDrawer';

interface VerifyTarget {
  kind: 'node' | 'edge' | 'mention';
  title: ReactNode;
  summary?: string;
  evidence?: KnowledgeEvidence[];
  sourceDocumentIds: string[];
  focusNodeIds: string[];
}

const PRIORITIES: KnowledgePriority[] = ['P0', 'P1', 'P2', 'P3'];

const PARSE_STATUS_LABEL: Record<string, string> = {
  pending: '排队中',
  parsing: '解析中',
  extracting: '抽取中',
  draft_ready: '已就绪',
  failed: '失败',
};

const EDGE_REL_LABEL: Record<KnowledgeFeatureEdgeRel, string> = {
  contains: '包含',
  depends_on: '依赖',
  prerequisite: '前置',
  related: '相关',
};

const PRIORITY_HINT: Record<KnowledgePriority, string> = {
  P0: '冲突 / 需优先确认',
  P1: '低置信，建议核对',
  P2: '关键关系（包含 / 依赖等）',
  P3: '高置信功能节点，可批量通过',
};

const NODE_KIND_LABEL: Record<KnowledgeNodeKind, string> = {
  module: '模块',
  page: '页面',
  feature: '功能',
};

type ReviewSection = 'skeleton' | 'anomaly' | 'features' | 'auto_spot';

const REVIEW_SECTION_OPTIONS: Array<{
  value: ReviewSection;
  label: string;
}> = [
  { value: 'skeleton', label: '骨架' },
  { value: 'anomaly', label: '例外' },
  { value: 'features', label: '功能待审' },
  { value: 'auto_spot', label: '自动过抽检' },
];

const REVIEW_SECTION_HINT: Record<ReviewSection, string> = {
  skeleton:
    '可选：核对模块/页面骨架。安全项已自动放行；无例外时可直接去发布。',
  anomaly:
    '主路径：仅处理 P0 / 无依据等例外。可先「Agent 回源」再人工处理；处理完即可发布。',
  features:
    '非主路径。安全 Feature 已自动接受；需改结构请到图谱高级编辑。',
  auto_spot: '抽查自动接受项；有问题可退回拒绝。',
};

type DocsStep = 'docs' | 'review' | 'publish';

const DOCS_STEPS: Array<{ key: DocsStep; title: string }> = [
  { key: 'docs', title: '文档' },
  { key: 'review', title: '例外' },
  { key: 'publish', title: '发布' },
];

function parseDocsStep(raw: string | null): DocsStep {
  if (raw === 'review' || raw === 'publish' || raw === 'docs') return raw;
  return 'docs';
}

function resolveNodeKind(node: KnowledgeGraphFeatureNode): KnowledgeNodeKind {
  return node.kind ?? 'feature';
}

function hasEvidenceQuote(evidence?: KnowledgeEvidence[]): boolean {
  return (evidence ?? []).some((e) => Boolean(e.quote?.trim()));
}

function isPendingAnomaly(
  priority: KnowledgePriority,
  evidence?: KnowledgeEvidence[],
): boolean {
  return priority === 'P0' || !hasEvidenceQuote(evidence);
}

function confirmAction(options: {
  title: string;
  content: ReactNode;
  okText?: string;
  okType?: 'primary' | 'danger';
}): Promise<boolean> {
  return new Promise((resolve) => {
    Modal.confirm({
      title: options.title,
      content: options.content,
      okText: options.okText ?? '确认',
      cancelText: '取消',
      okButtonProps: {
        danger: options.okType === 'danger',
      },
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

export function RequirementsPage({ system }: { system: ConnectedSystem }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [docs, setDocs] = useState<KnowledgeDocumentMeta[]>([]);
  const [draft, setDraft] = useState<KnowledgeGraphDraft | null>(null);
  const [priorityTab, setPriorityTab] = useState<KnowledgePriority>('P0');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showMentions, setShowMentions] = useState(false);
  const [planInput, setPlanInput] = useState('');
  const [planResult, setPlanResult] = useState<KnowledgePlanResult | null>(
    null,
  );
  const [planBusy, setPlanBusy] = useState(false);
  const [verifyTarget, setVerifyTarget] = useState<VerifyTarget | null>(null);
  const [highlightNodeId, setHighlightNodeId] = useState<string | null>(null);
  const [uploadDocumentRole, setUploadDocumentRole] =
    useState<KnowledgeDocumentRole>('requirement');
  const [docRoleFilter, setDocRoleFilter] = useState<
    'all' | KnowledgeDocumentRole
  >('all');
  const [pendingUploadFile, setPendingUploadFile] = useState<File | null>(null);
  const [uploadModalRole, setUploadModalRole] =
    useState<KnowledgeDocumentRole>('requirement');
  const [uploadModalHint, setUploadModalHint] = useState('');
  const [showPlan, setShowPlan] = useState(false);
  const [hintEditDoc, setHintEditDoc] = useState<KnowledgeDocumentMeta | null>(
    null,
  );
  const [hintEditValue, setHintEditValue] = useState('');
  const [reviewSection, setReviewSection] = useState<ReviewSection>('anomaly');
  const [impactDoc, setImpactDoc] = useState<KnowledgeDocumentMeta | null>(
    null,
  );

  const activeStep = parseDocsStep(searchParams.get('step'));
  const filterDocumentId = searchParams.get('documentId');
  const filterDocumentName = useMemo(() => {
    if (!filterDocumentId) return null;
    return docs.find((d) => d.id === filterDocumentId)?.filename ?? null;
  }, [docs, filterDocumentId]);

  function matchesDocumentFilter(sourceDocumentIds: string[] | undefined) {
    if (!filterDocumentId) return true;
    return (sourceDocumentIds ?? []).includes(filterDocumentId);
  }

  function setActiveStep(step: DocsStep) {
    const next = new URLSearchParams(searchParams);
    if (step === 'docs') next.delete('step');
    else next.set('step', step);
    setSearchParams(next, { replace: true });
  }

  function clearDocumentFilter() {
    const next = new URLSearchParams(searchParams);
    next.delete('documentId');
    setSearchParams(next, { replace: true });
  }

  function gotoReviewForDocument(documentId: string) {
    const next = new URLSearchParams(searchParams);
    next.set('step', 'review');
    next.set('documentId', documentId);
    setSearchParams(next, { replace: true });
    setImpactDoc(null);
  }

  async function onPlan() {
    setPlanBusy(true);
    setError(null);
    try {
      const result = await planKnowledge(system.id, planInput);
      setPlanResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlanBusy(false);
    }
  }

  const refresh = useCallback(async () => {
    const [d, g] = await Promise.all([
      listKnowledgeDocuments(system.id),
      getKnowledgeDraft(system.id),
    ]);
    setDocs(d);
    setDraft(g);
  }, [system.id]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setError(null);
        await refresh();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  useEffect(() => {
    const pending = docs.some((d) =>
      ['pending', 'parsing', 'extracting'].includes(d.parseStatus),
    );
    if (!pending) return;
    const t = window.setInterval(() => {
      void refresh().catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(t);
  }, [docs, refresh]);

  const nodeByRef = useMemo(() => {
    const map = new Map<string, KnowledgeGraphFeatureNode>();
    if (!draft) return map;
    for (const n of draft.graph.nodes) {
      map.set(n.id, n);
      map.set(n.featureId, n);
    }
    return map;
  }, [draft]);

  useEffect(() => {
    const reviewNode = searchParams.get('reviewNode');
    if (!reviewNode || !draft) return;

    const node = draft.graph.nodes.find((n) => n.id === reviewNode);
    const next = new URLSearchParams(searchParams);
    next.set('step', 'review');
    next.delete('reviewNode');
    setSearchParams(next, { replace: true });

    if (!node) {
      antMessage.warning('未找到要审阅的功能节点');
      return;
    }

    if (node.reviewStatus !== 'pending') {
      const statusLabel =
        node.reviewStatus === 'accepted'
          ? '已接受'
          : node.reviewStatus === 'rejected'
            ? '已拒绝'
            : node.reviewStatus;
      antMessage.info(`「${node.title}」当前为${statusLabel}，不在待审列表`);
      return;
    }

    setPriorityTab(node.priority);
    setHighlightNodeId(node.id);
    const kind = resolveNodeKind(node);
    if (kind === 'module' || kind === 'page') {
      setReviewSection('skeleton');
    } else if (isPendingAnomaly(node.priority, node.evidence)) {
      setReviewSection('anomaly');
    } else {
      setReviewSection('features');
    }
  }, [draft, searchParams, setSearchParams]);

  useEffect(() => {
    if (!highlightNodeId) return;
    const el = document.querySelector(
      `[data-review-node-id="${CSS.escape(highlightNodeId)}"]`,
    );
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const t = window.setTimeout(() => setHighlightNodeId(null), 2000);
    return () => window.clearTimeout(t);
  }, [highlightNodeId, priorityTab, reviewSection]);

  const sectionCounts = useMemo(() => {
    const counts = {
      skeleton: 0,
      anomaly: 0,
      features: 0,
      auto_spot: 0,
    };
    if (!draft) return counts;
    for (const n of draft.graph.nodes) {
      if (!matchesDocumentFilter(n.sourceDocumentIds)) continue;
      if (n.reviewStatus === 'pending') {
        const kind = resolveNodeKind(n);
        const anomaly = isPendingAnomaly(n.priority, n.evidence);
        if (kind === 'module' || kind === 'page') counts.skeleton += 1;
        if (anomaly) counts.anomaly += 1;
        // 功能待审：仅非异常的 feature，避免与异常区重复计数
        if (kind === 'feature' && !anomaly) counts.features += 1;
      }
      if (
        n.reviewStatus === 'accepted' &&
        n.autoReview?.autoAccepted === true
      ) {
        counts.auto_spot += 1;
      }
    }
    for (const e of draft.graph.edges) {
      if (!matchesDocumentFilter(e.sourceDocumentIds)) continue;
      if (
        e.reviewStatus === 'pending' &&
        isPendingAnomaly(e.priority, e.evidence)
      ) {
        counts.anomaly += 1;
      }
    }
    for (const m of draft.pageMentions) {
      if (!matchesDocumentFilter(m.sourceDocumentIds)) continue;
      if (
        m.reviewStatus === 'pending' &&
        isPendingAnomaly(m.priority, m.evidence)
      ) {
        counts.anomaly += 1;
      }
    }
    return counts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  /** 功能待审分区的 P0–P3：只统计非异常的 pending feature */
  const featurePriorityCounts = useMemo(() => {
    const counts: Record<KnowledgePriority, number> = {
      P0: 0,
      P1: 0,
      P2: 0,
      P3: 0,
    };
    if (!draft) return counts;
    for (const n of draft.graph.nodes) {
      if (n.reviewStatus !== 'pending') continue;
      if (!matchesDocumentFilter(n.sourceDocumentIds)) continue;
      if (resolveNodeKind(n) !== 'feature') continue;
      if (isPendingAnomaly(n.priority, n.evidence)) continue;
      counts[n.priority] += 1;
    }
    return counts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  const skeletonNodes = useMemo(() => {
    if (!draft) return [];
    return draft.graph.nodes
      .filter((n) => {
        if (n.reviewStatus !== 'pending') return false;
        if (!matchesDocumentFilter(n.sourceDocumentIds)) return false;
        const kind = resolveNodeKind(n);
        return kind === 'module' || kind === 'page';
      })
      .sort(
        (a, b) =>
          PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  const anomalyNodes = useMemo(() => {
    if (!draft) return [];
    return draft.graph.nodes
      .filter(
        (n) =>
          n.reviewStatus === 'pending' &&
          matchesDocumentFilter(n.sourceDocumentIds) &&
          isPendingAnomaly(n.priority, n.evidence),
      )
      .sort(
        (a, b) =>
          PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  const anomalyEdges = useMemo(() => {
    if (!draft) return [];
    return draft.graph.edges
      .filter(
        (e) =>
          e.reviewStatus === 'pending' &&
          matchesDocumentFilter(e.sourceDocumentIds) &&
          isPendingAnomaly(e.priority, e.evidence),
      )
      .sort(
        (a, b) =>
          PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  const anomalyMentions = useMemo(() => {
    if (!draft) return [];
    return draft.pageMentions
      .filter(
        (m) =>
          m.reviewStatus === 'pending' &&
          matchesDocumentFilter(m.sourceDocumentIds) &&
          isPendingAnomaly(m.priority, m.evidence),
      )
      .sort(
        (a, b) =>
          PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  const reviewFeatureNodes = useMemo(() => {
    if (!draft) return [];
    return draft.graph.nodes.filter(
      (n) =>
        n.reviewStatus === 'pending' &&
        matchesDocumentFilter(n.sourceDocumentIds) &&
        resolveNodeKind(n) === 'feature' &&
        n.priority === priorityTab &&
        !isPendingAnomaly(n.priority, n.evidence),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, priorityTab, filterDocumentId]);

  /** 功能区只展示「正常」待审边；缺摘录/P0 的边只在异常区 */
  const reviewEdges = useMemo(() => {
    if (!draft) return [];
    return draft.graph.edges.filter(
      (e) =>
        e.reviewStatus === 'pending' &&
        matchesDocumentFilter(e.sourceDocumentIds) &&
        e.priority === priorityTab &&
        !isPendingAnomaly(e.priority, e.evidence),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, priorityTab, filterDocumentId]);

  const reviewMentions = useMemo(() => {
    if (!showMentions || !draft) return [];
    return draft.pageMentions.filter(
      (m) =>
        m.reviewStatus === 'pending' &&
        matchesDocumentFilter(m.sourceDocumentIds) &&
        m.priority === priorityTab &&
        !isPendingAnomaly(m.priority, m.evidence),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, priorityTab, showMentions, filterDocumentId]);

  const autoSpotNodes = useMemo(() => {
    if (!draft) return [];
    return draft.graph.nodes
      .filter(
        (n) =>
          n.reviewStatus === 'accepted' &&
          matchesDocumentFilter(n.sourceDocumentIds) &&
          n.autoReview?.autoAccepted === true,
      )
      .sort(
        (a, b) =>
          PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterDocumentId]);

  const hasReviewItems = (() => {
    switch (reviewSection) {
      case 'skeleton':
        return skeletonNodes.length > 0;
      case 'anomaly':
        return (
          anomalyNodes.length + anomalyEdges.length + anomalyMentions.length > 0
        );
      case 'features':
        return (
          reviewFeatureNodes.length +
            reviewEdges.length +
            reviewMentions.length >
          0
        );
      case 'auto_spot':
        return autoSpotNodes.length > 0;
      default:
        return false;
    }
  })();

  const reviewTotals = useMemo(() => {
    const empty = { pending: 0, accepted: 0, rejected: 0 };
    if (!draft) return empty;
    const bump = (status: KnowledgeReviewStatus) => {
      if (status === 'pending') empty.pending += 1;
      else if (status === 'accepted') empty.accepted += 1;
      else if (status === 'rejected') empty.rejected += 1;
    };
    for (const n of draft.graph.nodes) bump(n.reviewStatus);
    for (const e of draft.graph.edges) bump(e.reviewStatus);
    for (const m of draft.pageMentions) bump(m.reviewStatus);
    return empty;
  }, [draft]);
  const pendingTotal = reviewTotals.pending;
  const acceptedTotal = reviewTotals.accepted;
  const rejectedTotal = reviewTotals.rejected;
  const mentionPending =
    draft?.pageMentions.filter((m) => m.reviewStatus === 'pending').length ?? 0;

  const filteredDocs = useMemo(() => {
    if (docRoleFilter === 'all') return docs;
    return docs.filter(
      (d) => (d.documentRole ?? 'requirement') === docRoleFilter,
    );
  }, [docs, docRoleFilter]);

  const stepHint: Record<DocsStep, string> = {
    docs: '上传并等待抽取；安全项会自动放行，只需处理少数例外后发布。',
    review: '只处理 P0 / 无依据例外；其余已自动接受。',
    publish: '无例外即可发布；有例外时须先处理完。',
  };

  function openUploadModal(file: File) {
    setPendingUploadFile(file);
    setUploadModalRole(uploadDocumentRole);
    setUploadModalHint('');
  }

  function closeUploadModal() {
    setPendingUploadFile(null);
    setUploadModalHint('');
  }

  async function confirmUpload(options?: { skipHint?: boolean }) {
    if (!pendingUploadFile) return;
    const file = pendingUploadFile;
    const role = uploadModalRole;
    const hint = options?.skipHint ? '' : uploadModalHint.trim();
    setBusy(true);
    setError(null);
    try {
      await uploadKnowledgeDocument(system.id, file, role, hint || undefined);
      setUploadDocumentRole(role);
      closeUploadModal();
      antMessage.success(`已上传 ${file.name}，正在解析/抽取…`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onPatchDoc(
    documentId: string,
    patch: {
      documentRole?: KnowledgeDocumentRole;
      extractHint?: string | null;
    },
  ): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await patchKnowledgeDocument(system.id, documentId, patch);
      await refresh();
      antMessage.success('已更新文档元数据（不会自动重新抽取，需手动重处理）');
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(
    kind: 'node' | 'edge' | 'mention',
    id: string,
    reviewStatus: KnowledgeReviewStatus,
  ) {
    setBusy(true);
    setError(null);
    try {
      const next = await reviewKnowledgeItems(system.id, [
        { kind, id, reviewStatus },
      ]);
      setDraft(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runAgentReview() {
    setBusy(true);
    setError(null);
    try {
      const next = await agentReviewKnowledge(system.id);
      setDraft(next);
      antMessage.success(
        '已完成 Agent 回源审阅（补依据 + 自动接受 + 清理废弃提及）',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function trustNonP0() {
    setBusy(true);
    setError(null);
    try {
      const next = await trustNonP0Knowledge(system.id);
      setDraft(next);
      antMessage.success('已放行安全项（P0 / 无依据仍保留为例外）');
      setReviewSection('anomaly');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const exceptionCount = useMemo(() => {
    if (!draft) return 0;
    let n = 0;
    for (const node of draft.graph.nodes) {
      if (node.reviewStatus !== 'pending') continue;
      if (node.priority === 'P0' || !hasEvidenceQuote(node.evidence)) n += 1;
    }
    for (const e of draft.graph.edges) {
      if (e.reviewStatus === 'pending' && e.priority === 'P0') n += 1;
    }
    return n;
  }, [draft]);

  async function batch(reviewStatus: KnowledgeReviewStatus) {
    setBusy(true);
    setError(null);
    try {
      const next = await batchReviewKnowledge(
        system.id,
        priorityTab,
        reviewStatus,
        showMentions,
      );
      setDraft(next);
      antMessage.success(`已对本档 ${priorityTab} 批量标记为 ${reviewStatus}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onPublish() {
    if (exceptionCount > 0) {
      antMessage.warning(
        `仍有 ${exceptionCount} 条例外（P0 或无依据），请先在「例外」步处理`,
      );
      setActiveStep('review');
      setReviewSection('anomaly');
      return;
    }
    const ok = await confirmAction({
      title: '确认发布？',
      content: '将发布当前已接受的知识（安全项已自动放行）。',
      okText: '发布',
    });
    if (!ok) return;

    setBusy(true);
    setError(null);
    try {
      const pkg = await publishKnowledge(system.id);
      antMessage.success(
        `已发布知识包 ${pkg.version}（${pkg.graph.nodes.length} 个功能）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onReprocessDoc(row: KnowledgeDocumentMeta) {
    const ok = await confirmAction({
      title: '确认重新处理？',
      content: `将重新解析并抽取「${row.filename}」，可能改写相关草稿节点。`,
      okText: '重处理',
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await reprocessKnowledgeDocument(system.id, row.id);
      await refresh();
      antMessage.success(`已开始重处理「${row.filename}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onDeleteDoc(row: KnowledgeDocumentMeta) {
    const ok = await confirmAction({
      title: '确认删除文档？',
      content: `删除「${row.filename}」后不可恢复，并将清理其贡献的草稿来源。`,
      okText: '删除',
      okType: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await deleteKnowledgeDocument(system.id, row.id);
      await refresh();
      antMessage.success(`已删除「${row.filename}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function openHintEditor(row: KnowledgeDocumentMeta) {
    setHintEditDoc(row);
    setHintEditValue(row.extractHint ?? '');
  }

  function closeHintEditor() {
    setHintEditDoc(null);
    setHintEditValue('');
  }

  async function saveHintEditor() {
    if (!hintEditDoc) return;
    const ok = await onPatchDoc(hintEditDoc.id, {
      extractHint: hintEditValue.trim() || null,
    });
    if (ok) closeHintEditor();
  }

  const HINT_PREVIEW_LEN = 28;

  const docColumns = [
    {
      title: '文件',
      dataIndex: 'filename',
      key: 'filename',
      ellipsis: true,
    },
    {
      title: '类型',
      dataIndex: 'documentRole',
      key: 'documentRole',
      width: 112,
      render: (
        role: KnowledgeDocumentRole | undefined,
        row: KnowledgeDocumentMeta,
      ) => (
        <Select<KnowledgeDocumentRole>
          size="small"
          disabled={busy}
          value={role ?? 'requirement'}
          style={{ width: 96 }}
          options={[
            { value: 'requirement', label: '需求' },
            { value: 'tech', label: '技术' },
          ]}
          onChange={(v) => void onPatchDoc(row.id, { documentRole: v })}
        />
      ),
    },
    {
      title: '抽取提示',
      dataIndex: 'extractHint',
      key: 'extractHint',
      width: 140,
      ellipsis: true,
      render: (hint: string | undefined, row: KnowledgeDocumentMeta) => {
        const text = hint?.trim();
        if (!text) {
          return (
            <Typography.Link
              className="text-13px!"
              type="secondary"
              onClick={() => openHintEditor(row)}
            >
              —
            </Typography.Link>
          );
        }
        const truncated =
          text.length > HINT_PREVIEW_LEN
            ? `${text.slice(0, HINT_PREVIEW_LEN)}…`
            : text;
        return (
          <Tooltip title={text}>
            <Typography.Link
              className="text-13px!"
              onClick={() => openHintEditor(row)}
            >
              {truncated}
            </Typography.Link>
          </Tooltip>
        );
      },
    },
    {
      title: '状态',
      dataIndex: 'parseStatus',
      key: 'parseStatus',
      width: 200,
      render: (status: string, row: KnowledgeDocumentMeta) => {
        const impactLabel = formatImpactSummaryTags(row.extractImpactSummary);
        return (
          <Space direction="vertical" size={0}>
            <Space size={4} wrap>
              <Tag color={statusColor(status, Boolean(row.error))}>
                {status === 'draft_ready' && row.error
                  ? '部分就绪'
                  : (PARSE_STATUS_LABEL[status] ?? status)}
              </Tag>
              {row.needsReextract ? (
                <Tooltip title="类型或抽取提示已变更，需手动重处理才会按新参数抽取">
                  <Tag color="warning">待抽取</Tag>
                </Tooltip>
              ) : null}
              {impactLabel ? (
                <Tooltip title="最近一次抽取贡献：+新建 ~补强 △更新 !冲突">
                  <Tag color="processing">{impactLabel}</Tag>
                </Tooltip>
              ) : null}
            </Space>
            {row.error ? (
              <Typography.Text type="danger" className="text-12px!">
                {row.error}
              </Typography.Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: '大小',
      dataIndex: 'sizeBytes',
      key: 'sizeBytes',
      width: 100,
      render: (n: number) => `${Math.round(n / 1024)} KB`,
    },
    {
      title: '操作',
      key: 'actions',
      width: 320,
      render: (_: unknown, row: KnowledgeDocumentMeta) => (
        <Space wrap>
          <Button
            size="small"
            icon={<EyeOutlined />}
            onClick={() => navigate(documentPreviewPath(system.id, row.id))}
          >
            预览
          </Button>
          <Button
            size="small"
            icon={<FileSearchOutlined />}
            disabled={row.parseStatus !== 'draft_ready'}
            onClick={() => setImpactDoc(row)}
          >
            贡献
          </Button>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            disabled={busy}
            onClick={() => void onReprocessDoc(row)}
          >
            重处理
          </Button>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={busy}
            onClick={() => void onDeleteDoc(row)}
          >
            删除
          </Button>
        </Space>
      ),
    },
  ];

  const uploadProps = {
    accept: '.md,.txt,.docx,.pdf',
    showUploadList: false as const,
    beforeUpload: (file: File) => {
      openUploadModal(file);
      return false;
    },
    disabled: busy || Boolean(pendingUploadFile),
  };

  return (
    <div className="page-scroll w-full">
      <div className="mb-8px flex flex-wrap items-center gap-10px">
        <Typography.Title level={4} className="mb-0! mt-0!">
          {system.name}
        </Typography.Title>
        <Segmented
          value={activeStep}
          onChange={(v) => setActiveStep(v as DocsStep)}
          options={DOCS_STEPS.map((s) => ({ label: s.title, value: s.key }))}
        />
        <div className="flex-1 min-w-8px" />
        {activeStep === 'docs' ? (
          <Space wrap size={8} align="center">
            <Typography.Text type="secondary" className="text-13px!">
              筛选
            </Typography.Text>
            <Select<'all' | KnowledgeDocumentRole>
              value={docRoleFilter}
              disabled={busy}
              style={{ width: 120 }}
              options={[
                { value: 'all', label: '全部类型' },
                { value: 'requirement', label: '需求' },
                { value: 'tech', label: '技术' },
              ]}
              onChange={setDocRoleFilter}
            />
            <Upload {...uploadProps}>
              <Button
                type="primary"
                icon={<CloudUploadOutlined />}
                loading={busy}
              >
                上传文档
              </Button>
            </Upload>
          </Space>
        ) : null}
        {activeStep === 'review' || activeStep === 'publish' ? (
          <Button
            size="small"
            type={showPlan ? 'primary' : 'default'}
            ghost={showPlan}
            icon={<ExperimentOutlined />}
            onClick={() => setShowPlan((v) => !v)}
          >
            {showPlan ? '收起试规划' : '试规划'}
          </Button>
        ) : null}
        {activeStep === 'review' ? (
          <Space wrap size={8}>
            <Button
              size="small"
              type="primary"
              disabled={busy || !draft}
              loading={busy}
              icon={<FileSearchOutlined />}
              onClick={() => void runAgentReview()}
            >
              Agent 回源审阅
            </Button>
            <Button
              size="small"
              disabled={busy || !draft}
              icon={<CheckOutlined />}
              onClick={() => void trustNonP0()}
            >
              放行安全项
            </Button>
            {reviewSection === 'features' ? (
              <>
                <Checkbox
                  checked={showMentions}
                  onChange={(e) => setShowMentions(e.target.checked)}
                >
                  页面提及
                </Checkbox>
                <Button
                  size="small"
                  disabled={busy}
                  icon={<CheckOutlined />}
                  onClick={() => void batch('accepted')}
                >
                  本档接受
                </Button>
                <Button
                  size="small"
                  disabled={busy}
                  icon={<CloseOutlined />}
                  onClick={() => void batch('rejected')}
                >
                  本档拒绝
                </Button>
              </>
            ) : null}
          </Space>
        ) : null}
        {activeStep === 'publish' ? (
          <Button
            type="primary"
            icon={<SendOutlined />}
            disabled={busy || !draft || exceptionCount > 0}
            loading={busy}
            onClick={() => void onPublish()}
          >
            手动发布
          </Button>
        ) : null}
      </div>

      <Typography.Paragraph type="secondary" className="mb-10px! text-13px!">
        {stepHint[activeStep]}
      </Typography.Paragraph>

      {error ? (
        <Alert
          className="mb-12px"
          type="error"
          showIcon
          closable
          message={error}
          description="若为本地新库，请检查知识库建表与 server 日志。"
          onClose={() => setError(null)}
        />
      ) : null}

      {showPlan && (activeStep === 'review' || activeStep === 'publish') ? (
        <div className="mb-12px p-12px rounded-8px border border-line bg-#fafbfc">
          <Typography.Text strong className="mb-6px block">
            <ExperimentOutlined className="mr-6px" />
            试规划
          </Typography.Text>
          <Space.Compact className="w-full">
            <Input
              value={planInput}
              onChange={(e) => setPlanInput(e.target.value)}
              placeholder="例如：加入 1111 课程 / 工作台有哪些模块"
              onPressEnter={() => void onPlan()}
            />
            <Button
              type="primary"
              loading={planBusy}
              onClick={() => void onPlan()}
            >
              生成规划
            </Button>
          </Space.Compact>
          {planResult ? (
            <div className="mt-8px">
              <PlanResultView result={planResult} />
            </div>
          ) : null}
        </div>
      ) : null}

      {activeStep === 'docs' ? (
        <div>
          {docs.length === 0 ? (
            <div>
              <Upload.Dragger {...uploadProps} className="docs-upload-drop">
                <p className="ant-upload-drag-icon">
                  <InboxOutlined />
                </p>
                <p className="ant-upload-text">点击或拖拽文档到此处</p>
                <p className="ant-upload-hint">
                  支持 .md / .txt / .docx / .pdf ·
                  选文件后可指定类型与可选提示词
                </p>
              </Upload.Dragger>
            </div>
          ) : (
            <Table
              rowKey="id"
              size="middle"
              pagination={filteredDocs.length > 8 ? { pageSize: 8 } : false}
              locale={{
                emptyText:
                  docRoleFilter === 'all' ? '暂无文档' : '当前筛选下无文档',
              }}
              dataSource={filteredDocs}
              columns={docColumns}
            />
          )}
        </div>
      ) : null}

      {activeStep === 'review' ? (
        <div>
          {filterDocumentId ? (
            <Alert
              className="mb-10px"
              type="info"
              showIcon
              message={`仅显示文档相关待审：${filterDocumentName ?? filterDocumentId}`}
              action={
                <Button size="small" onClick={clearDocumentFilter}>
                  清除筛选
                </Button>
              }
            />
          ) : null}
          <Segmented<ReviewSection>
            className="mb-10px"
            value={reviewSection}
            onChange={(v) => setReviewSection(v)}
            options={REVIEW_SECTION_OPTIONS.map((o) => ({
              value: o.value,
              label: (
                <span>
                  {o.label}
                  <Tag className="ml-6px mr-0!">{sectionCounts[o.value]}</Tag>
                </span>
              ),
            }))}
          />
          <Typography.Paragraph
            type="secondary"
            className="mb-10px! text-13px!"
          >
            {REVIEW_SECTION_HINT[reviewSection]}
          </Typography.Paragraph>

          {reviewSection === 'features' ? (
            <Space wrap className="mb-10px">
              {PRIORITIES.map((p) => (
                <Button
                  key={p}
                  size="small"
                  type={priorityTab === p ? 'primary' : 'default'}
                  onClick={() => setPriorityTab(p)}
                >
                  {p}
                  <Tag className="ml-6px mr-0!">{featurePriorityCounts[p]}</Tag>
                </Button>
              ))}
            </Space>
          ) : null}

          {reviewSection === 'features' ? (
            <Typography.Paragraph
              type="secondary"
              className="mb-12px! text-13px!"
            >
              {PRIORITY_HINT[priorityTab]}
              {priorityTab === 'P2'
                ? ' · 本档多为关系；功能节点通常在 P3'
                : null}
            </Typography.Paragraph>
          ) : null}

          {!draft ? (
            <Empty description="暂无草稿。上传文档并完成抽取后出现。" />
          ) : !hasReviewItems ? (
            <Empty
              description={
                reviewSection === 'features'
                  ? `本档 ${priorityTab} 已全部处理，或暂无待审项`
                  : '本分区暂无待处理项'
              }
            />
          ) : reviewSection === 'skeleton' ? (
            <Space direction="vertical" className="w-full" size={10}>
              {skeletonNodes.map((n) => (
                <FeatureReviewItem
                  key={n.id}
                  node={n}
                  busy={busy}
                  highlighted={highlightNodeId === n.id}
                  onVerify={() =>
                    setVerifyTarget({
                      kind: 'node',
                      title: n.title,
                      summary: n.summary,
                      evidence: n.evidence,
                      sourceDocumentIds: n.sourceDocumentIds,
                      focusNodeIds: [n.id],
                    })
                  }
                  onAccept={() => void setStatus('node', n.id, 'accepted')}
                  onReject={() => void setStatus('node', n.id, 'rejected')}
                />
              ))}
            </Space>
          ) : reviewSection === 'anomaly' ? (
            <Space direction="vertical" className="w-full" size={10}>
              {anomalyNodes.map((n) => (
                <FeatureReviewItem
                  key={n.id}
                  node={n}
                  busy={busy}
                  highlighted={highlightNodeId === n.id}
                  anomalyHints={[
                    n.priority === 'P0' ? 'P0' : null,
                    !hasEvidenceQuote(n.evidence) ? '缺摘录' : null,
                  ]}
                  onVerify={() =>
                    setVerifyTarget({
                      kind: 'node',
                      title: n.title,
                      summary: n.summary,
                      evidence: n.evidence,
                      sourceDocumentIds: n.sourceDocumentIds,
                      focusNodeIds: [n.id],
                    })
                  }
                  onAccept={() => void setStatus('node', n.id, 'accepted')}
                  onReject={() => void setStatus('node', n.id, 'rejected')}
                />
              ))}
              {anomalyEdges.map((e) => (
                <EdgeReviewItem
                  key={e.id}
                  edge={e}
                  resolve={nodeByRef}
                  busy={busy}
                  anomalyHints={[
                    e.priority === 'P0' ? 'P0' : null,
                    !hasEvidenceQuote(e.evidence) ? '缺摘录' : null,
                  ]}
                  onVerify={() =>
                    setVerifyTarget({
                      kind: 'edge',
                      title: `${resolveNodeTitle(e.from, nodeByRef)} ${EDGE_REL_LABEL[e.rel]} ${resolveNodeTitle(e.to, nodeByRef)}`,
                      evidence: e.evidence,
                      sourceDocumentIds: e.sourceDocumentIds,
                      focusNodeIds: [e.from, e.to],
                    })
                  }
                  onAccept={() => void setStatus('edge', e.id, 'accepted')}
                  onReject={() => void setStatus('edge', e.id, 'rejected')}
                />
              ))}
              {anomalyMentions.map((m) => (
                <ReviewItemShell
                  key={m.id}
                  badge="页面提及"
                  badgeColor="purple"
                  title={m.label}
                  meta={[
                    m.hintedPath ? `路径提示 ${m.hintedPath}` : null,
                    `置信 ${m.confidence.toFixed(2)}`,
                    m.priority === 'P0' ? 'P0' : null,
                    !hasEvidenceQuote(m.evidence) ? '缺摘录' : null,
                  ]}
                  evidence={m.evidence}
                  busy={busy}
                  onVerify={() =>
                    setVerifyTarget({
                      kind: 'mention',
                      title: m.label,
                      evidence: m.evidence,
                      sourceDocumentIds: m.sourceDocumentIds,
                      focusNodeIds: [],
                    })
                  }
                  onAccept={() => void setStatus('mention', m.id, 'accepted')}
                  onReject={() => void setStatus('mention', m.id, 'rejected')}
                />
              ))}
            </Space>
          ) : reviewSection === 'auto_spot' ? (
            <Space direction="vertical" className="w-full" size={10}>
              {autoSpotNodes.map((n) => (
                <AutoSpotReviewItem
                  key={n.id}
                  node={n}
                  busy={busy}
                  onVerify={() =>
                    setVerifyTarget({
                      kind: 'node',
                      title: n.title,
                      summary: n.summary,
                      evidence: n.evidence,
                      sourceDocumentIds: n.sourceDocumentIds,
                      focusNodeIds: [n.id],
                    })
                  }
                  onReject={() => void setStatus('node', n.id, 'rejected')}
                />
              ))}
            </Space>
          ) : (
            <div className="w-full">
              <Collapse
                defaultActiveKey={[]}
                className="mb-10px"
                items={[
                  {
                    key: 'pending-features',
                    label: (
                      <span>
                        待审功能节点
                        <Tag className="ml-8px">
                          {reviewFeatureNodes.length}
                        </Tag>
                      </span>
                    ),
                    children: (
                      <Space direction="vertical" className="w-full" size={10}>
                        {reviewFeatureNodes.length === 0 ? (
                          <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={`本档 ${priorityTab} 暂无待审功能`}
                          />
                        ) : (
                          reviewFeatureNodes.map((n) => (
                            <FeatureReviewItem
                              key={n.id}
                              node={n}
                              busy={busy}
                              highlighted={highlightNodeId === n.id}
                              onVerify={() =>
                                setVerifyTarget({
                                  kind: 'node',
                                  title: n.title,
                                  summary: n.summary,
                                  evidence: n.evidence,
                                  sourceDocumentIds: n.sourceDocumentIds,
                                  focusNodeIds: [n.id],
                                })
                              }
                              onAccept={() =>
                                void setStatus('node', n.id, 'accepted')
                              }
                              onReject={() =>
                                void setStatus('node', n.id, 'rejected')
                              }
                            />
                          ))
                        )}
                      </Space>
                    ),
                  },
                ]}
              />
              <Space direction="vertical" className="w-full" size={10}>
                {reviewEdges.map((e) => (
                  <EdgeReviewItem
                    key={e.id}
                    edge={e}
                    resolve={nodeByRef}
                    busy={busy}
                    onVerify={() =>
                      setVerifyTarget({
                        kind: 'edge',
                        title: `${resolveNodeTitle(e.from, nodeByRef)} ${EDGE_REL_LABEL[e.rel]} ${resolveNodeTitle(e.to, nodeByRef)}`,
                        evidence: e.evidence,
                        sourceDocumentIds: e.sourceDocumentIds,
                        focusNodeIds: [e.from, e.to],
                      })
                    }
                    onAccept={() => void setStatus('edge', e.id, 'accepted')}
                    onReject={() => void setStatus('edge', e.id, 'rejected')}
                  />
                ))}
                {reviewMentions.map((m) => (
                  <ReviewItemShell
                    key={m.id}
                    badge="页面提及"
                    badgeColor="purple"
                    title={m.label}
                    meta={[
                      m.hintedPath ? `路径提示 ${m.hintedPath}` : null,
                      `置信 ${m.confidence.toFixed(2)}`,
                    ]}
                    evidence={m.evidence}
                    busy={busy}
                    onVerify={() =>
                      setVerifyTarget({
                        kind: 'mention',
                        title: m.label,
                        evidence: m.evidence,
                        sourceDocumentIds: m.sourceDocumentIds,
                        focusNodeIds: [],
                      })
                    }
                    onAccept={() => void setStatus('mention', m.id, 'accepted')}
                    onReject={() => void setStatus('mention', m.id, 'rejected')}
                  />
                ))}
              </Space>
            </div>
          )}
        </div>
      ) : null}

      {activeStep === 'publish' ? (
        <div className="p-16px rounded-8px border border-line bg-#fafbfc w-full">
          <Space direction="vertical" size={10} className="w-full">
            {exceptionCount > 0 ? (
              <Alert
                type="warning"
                showIcon
                message={`仍有 ${exceptionCount} 条例外（P0 或无依据），发布已禁用`}
                action={
                  <Button
                    size="small"
                    onClick={() => {
                      setActiveStep('review');
                      setReviewSection('anomaly');
                    }}
                  >
                    去处理例外
                  </Button>
                }
              />
            ) : (
              <Alert
                type="success"
                showIcon
                message="无发布例外，可以发布知识包"
              />
            )}
            <Typography.Text>
              例外 {exceptionCount} · 已接受 {acceptedTotal} · 已拒绝{' '}
              {rejectedTotal}
              {pendingTotal > exceptionCount
                ? ` · 其他待审 ${pendingTotal - exceptionCount}（发布前会自动放行安全项）`
                : ''}
            </Typography.Text>
            <Typography.Text type="secondary" className="text-13px">
              正式包仅含 accepted。日常无需逐条审 Feature；图谱编辑仅作逃生舱。
              {mentionPending > 0
                ? `（页面提及待审 ${mentionPending}，不挡发布）`
                : ''}
            </Typography.Text>
          </Space>
        </div>
      ) : null}

      <VerifyDrawer
        open={Boolean(verifyTarget)}
        target={verifyTarget}
        draft={draft}
        systemId={system.id}
        docs={docs}
        onClose={() => setVerifyTarget(null)}
      />

      <Modal
        title={
          pendingUploadFile ? `上传 · ${pendingUploadFile.name}` : '上传文档'
        }
        open={Boolean(pendingUploadFile)}
        onCancel={() => {
          if (!busy) closeUploadModal();
        }}
        maskClosable={!busy}
        footer={
          <Space wrap>
            <Button disabled={busy} onClick={closeUploadModal}>
              取消
            </Button>
            <Button
              disabled={busy}
              onClick={() => void confirmUpload({ skipHint: true })}
            >
              跳过提示词并上传
            </Button>
            <Button
              type="primary"
              loading={busy}
              onClick={() => void confirmUpload()}
            >
              确认上传
            </Button>
          </Space>
        }
      >
        <Typography.Paragraph type="secondary" className="text-13px! mb-12px!">
          选择文档类型；提示词可选，写入后在抽取 / 重处理时注入。
        </Typography.Paragraph>
        <div className="mb-12px">
          <Typography.Text type="secondary" className="text-12px! block mb-4px">
            上传为
          </Typography.Text>
          <Select<KnowledgeDocumentRole>
            value={uploadModalRole}
            disabled={busy}
            className="w-full"
            options={[
              { value: 'requirement', label: '需求文档' },
              { value: 'tech', label: '技术文档' },
            ]}
            onChange={setUploadModalRole}
          />
        </div>
        <div>
          <Typography.Text type="secondary" className="text-12px! block mb-4px">
            抽取提示词（可选）
          </Typography.Text>
          <Input.TextArea
            value={uploadModalHint}
            disabled={busy}
            rows={4}
            placeholder="例如：忽略附录；模块名以「工作台」为准…"
            onChange={(e) => setUploadModalHint(e.target.value)}
          />
        </div>
      </Modal>

      <Modal
        title={
          hintEditDoc ? `抽取提示词 · ${hintEditDoc.filename}` : '抽取提示词'
        }
        open={Boolean(hintEditDoc)}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        onOk={() => void saveHintEditor()}
        onCancel={closeHintEditor}
      >
        <Typography.Paragraph type="secondary" className="text-13px!">
          仅更新元数据，不会自动重新抽取；若需生效请对该文档「重处理」。
        </Typography.Paragraph>
        <Input.TextArea
          value={hintEditValue}
          rows={5}
          placeholder="例如：忽略附录；模块名以「工作台」为准…"
          onChange={(e) => setHintEditValue(e.target.value)}
        />
      </Modal>

      <DocumentImpactDrawer
        open={Boolean(impactDoc)}
        platformId={system.id}
        document={impactDoc}
        onClose={() => setImpactDoc(null)}
        onGotoReview={gotoReviewForDocument}
        onVerifyNode={(nodeId, title) => {
          const node = draft?.graph.nodes.find((n) => n.id === nodeId);
          setVerifyTarget({
            kind: 'node',
            title: node?.title ?? title,
            summary: node?.summary,
            evidence: node?.evidence,
            sourceDocumentIds: node?.sourceDocumentIds ?? [],
            focusNodeIds: [nodeId],
          });
        }}
      />
    </div>
  );
}

function statusColor(status: string, hasError = false): string {
  if (status === 'draft_ready') return hasError ? 'warning' : 'success';
  if (status === 'failed') return 'error';
  if (status === 'extracting' || status === 'parsing') return 'processing';
  return 'default';
}

function resolveNodeTitle(
  ref: string,
  map: Map<string, KnowledgeGraphFeatureNode>,
): string {
  const node = map.get(ref);
  if (node?.title) return node.title;
  return ref.replace(/^feat:/, '');
}

function FeatureReviewItem({
  node,
  busy,
  highlighted,
  anomalyHints,
  onVerify,
  onAccept,
  onReject,
}: {
  node: KnowledgeGraphFeatureNode;
  busy: boolean;
  highlighted?: boolean;
  anomalyHints?: Array<string | null | undefined>;
  onVerify: () => void;
  onAccept: () => void;
  onReject: () => void;
}) {
  const nodeKind = resolveNodeKind(node);
  return (
    <ReviewItemShell
      badge={NODE_KIND_LABEL[nodeKind]}
      badgeColor={
        nodeKind === 'module'
          ? 'geekblue'
          : nodeKind === 'page'
            ? 'green'
            : 'blue'
      }
      title={node.title}
      meta={[
        `${node.priority}`,
        `标识 ${node.featureId}`,
        `置信 ${node.confidence.toFixed(2)}`,
        ...(anomalyHints ?? []),
      ]}
      body={node.summary}
      evidence={node.evidence}
      busy={busy}
      nodeId={node.id}
      highlighted={highlighted}
      onVerify={onVerify}
      onAccept={onAccept}
      onReject={onReject}
    />
  );
}

function AutoSpotReviewItem({
  node,
  busy,
  onVerify,
  onReject,
}: {
  node: KnowledgeGraphFeatureNode;
  busy: boolean;
  onVerify: () => void;
  onReject: () => void;
}) {
  const nodeKind = resolveNodeKind(node);
  const ruleIds = node.autoReview?.ruleIds ?? [];
  return (
    <ReviewItemShell
      badge={NODE_KIND_LABEL[nodeKind]}
      badgeColor="gold"
      title={node.title}
      meta={[
        `${node.priority}`,
        `标识 ${node.featureId}`,
        `置信 ${node.confidence.toFixed(2)}`,
        '自动接受',
      ]}
      body={node.summary}
      evidence={node.evidence}
      ruleIds={ruleIds}
      busy={busy}
      nodeId={node.id}
      readOnly
      onVerify={onVerify}
      onAccept={() => undefined}
      onReject={onReject}
      rejectLabel="退回拒绝"
    />
  );
}

function EdgeReviewItem({
  edge,
  resolve,
  busy,
  anomalyHints,
  onVerify,
  onAccept,
  onReject,
}: {
  edge: KnowledgeGraphEdge;
  resolve: Map<string, KnowledgeGraphFeatureNode>;
  busy: boolean;
  anomalyHints?: Array<string | null | undefined>;
  onVerify: () => void;
  onAccept: () => void;
  onReject: () => void;
}) {
  const fromTitle = resolveNodeTitle(edge.from, resolve);
  const toTitle = resolveNodeTitle(edge.to, resolve);
  const rel = EDGE_REL_LABEL[edge.rel] ?? edge.rel;

  return (
    <ReviewItemShell
      badge="关系"
      badgeColor="cyan"
      title={
        <span className="inline-flex flex-wrap items-center gap-6px">
          <span>{fromTitle}</span>
          <Tag className="m-0!">{rel}</Tag>
          <span>{toTitle}</span>
        </span>
      }
      meta={[
        `${edge.priority}`,
        `置信 ${edge.confidence.toFixed(2)}`,
        ...(anomalyHints ?? []),
      ]}
      evidence={edge.evidence}
      busy={busy}
      onVerify={onVerify}
      onAccept={onAccept}
      onReject={onReject}
    />
  );
}

function ReviewItemShell({
  badge,
  badgeColor,
  title,
  meta,
  body,
  evidence,
  ruleIds,
  busy,
  nodeId,
  highlighted,
  readOnly,
  rejectLabel,
  onVerify,
  onAccept,
  onReject,
}: {
  badge: string;
  badgeColor: string;
  title: ReactNode;
  meta?: Array<string | null | undefined>;
  body?: string;
  evidence?: KnowledgeEvidence[];
  ruleIds?: string[];
  busy: boolean;
  nodeId?: string;
  highlighted?: boolean;
  readOnly?: boolean;
  rejectLabel?: string;
  onVerify?: () => void;
  onAccept: () => void;
  onReject: () => void;
}) {
  const metaBits = (meta ?? []).filter(Boolean) as string[];
  const quotes = (evidence ?? [])
    .map((e) => e.quote?.trim())
    .filter(Boolean)
    .slice(0, 2);

  return (
    <div
      data-review-node-id={nodeId}
      className={`rounded-8px border border-line bg-#fafbfc p-14px${highlighted ? ' review-card-highlight' : ''}`}
    >
      <div className="flex justify-between gap-12px items-start">
        <div className="min-w-0 flex-1">
          <div className="mb-6px flex flex-wrap items-center gap-8px">
            <Tag color={badgeColor} className="m-0!">
              {badge}
            </Tag>
            <Typography.Text strong className="text-15px!">
              {title}
            </Typography.Text>
          </div>
          {metaBits.length ? (
            <Typography.Text type="secondary" className="text-12px!">
              {metaBits.join(' · ')}
            </Typography.Text>
          ) : null}
          {body ? (
            <Typography.Paragraph className="mb-0! mt-8px! text-13px!">
              {body}
            </Typography.Paragraph>
          ) : null}
          {quotes.length ? (
            <div className="mt-10px space-y-6px">
              {quotes.map((q, i) => (
                <blockquote
                  key={`${i}-${q.slice(0, 24)}`}
                  className="m-0 pl-10px border-l-3px border-#c5d2de text-12px text-#5a6b7d leading-20px"
                >
                  {q}
                </blockquote>
              ))}
            </div>
          ) : null}
          {ruleIds?.length ? (
            <div className="mt-10px">
              <Typography.Text type="secondary" className="text-12px! mr-6px">
                机检规则
              </Typography.Text>
              <Space wrap size={4}>
                {ruleIds.map((id) => (
                  <Tag key={id} className="m-0!">
                    {id}
                  </Tag>
                ))}
              </Space>
            </div>
          ) : null}
        </div>
        <Space className="shrink-0" wrap>
          {onVerify ? (
            <Button
              size="small"
              icon={<FileSearchOutlined />}
              disabled={busy}
              onClick={onVerify}
            >
              核验依据
            </Button>
          ) : null}
          {readOnly ? null : (
            <Button
              size="small"
              type="primary"
              ghost
              disabled={busy}
              onClick={onAccept}
            >
              接受
            </Button>
          )}
          <Button size="small" danger disabled={busy} onClick={onReject}>
            {rejectLabel ?? '拒绝'}
          </Button>
        </Space>
      </div>
    </div>
  );
}

const STEP_KIND_LABEL: Record<string, string> = {
  entry: '入口',
  prerequisite: '前置',
  action: '目标',
  related: '相关',
  module: '模块',
};

const INTENT_LABEL: Record<string, { text: string; color: string }> = {
  list: { text: '清单', color: 'cyan' },
  operate: { text: '操作路径', color: 'blue' },
};

const REVIEW_STATUS_LABEL: Record<KnowledgeReviewStatus, string> = {
  pending: '待审',
  accepted: '已接受',
  rejected: '已拒绝',
};

function PlanResultView({ result }: { result: KnowledgePlanResult }) {
  const intentMeta = INTENT_LABEL[result.intent] ?? INTENT_LABEL.operate;
  const actionTitle =
    result.intent === 'list' ? '上下文' : STEP_KIND_LABEL.action;

  return (
    <div className="rounded-8px border border-line p-14px bg-white">
      <Space wrap className="mb-8px">
        <Tag color="gold">干跑 · 未操作宿主</Tag>
        <Tag color={intentMeta.color}>意图：{intentMeta.text}</Tag>
        {result.matched ? (
          <>
            <Tag color="blue">匹配：{result.matched.title}</Tag>
            <Tag>{REVIEW_STATUS_LABEL[result.matched.reviewStatus]}</Tag>
          </>
        ) : (
          <Tag>未匹配</Tag>
        )}
      </Space>

      {result.warnings.length ? (
        <Alert
          className="mb-12px"
          type="warning"
          showIcon
          message={result.warnings.join('；')}
        />
      ) : null}

      {result.args.length ? (
        <div className="mb-12px">
          <Typography.Text type="secondary" className="text-12px!">
            抽取参数
          </Typography.Text>
          <div className="mt-4px">
            <Space wrap>
              {result.args.map((a) => (
                <Tag key={a.key} color="processing">
                  {a.label} = {a.value}
                </Tag>
              ))}
            </Space>
          </div>
        </div>
      ) : null}

      {result.steps.length ? (
        <Steps
          direction="vertical"
          size="small"
          current={result.steps.length}
          items={result.steps.map((s) => ({
            title: (
              <Space wrap>
                <span>
                  {s.kind === 'action'
                    ? actionTitle
                    : (STEP_KIND_LABEL[s.kind] ?? s.kind)}{' '}
                  · {s.title}
                </span>
                <Tag className="m-0!">
                  {REVIEW_STATUS_LABEL[s.reviewStatus]}
                </Tag>
              </Space>
            ),
            description: (
              <div>
                {s.summary ? (
                  <div className="text-12px text-#5a6b7d">{s.summary}</div>
                ) : null}
                {s.note ? (
                  <div className="text-12px text-#8a97a8">{s.note}</div>
                ) : null}
              </div>
            ),
          }))}
        />
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无规划步骤" />
      )}

      {result.pageMentions.length ? (
        <div className="mt-12px">
          <Typography.Text type="secondary" className="text-12px!">
            {result.intent === 'list'
              ? '相关路由提示（非正式模块清单）'
              : '页面提及'}
          </Typography.Text>
          <ul className="mt-6px mb-0 pl-18px text-13px">
            {result.pageMentions.map((m, i) => (
              <li key={`${m.label}-${i}`}>
                {m.label}
                {m.hintedPath ? (
                  <span className="text-#5a6b7d"> → {m.hintedPath}</span>
                ) : null}{' '}
                <Tag className="m-0!">
                  {REVIEW_STATUS_LABEL[m.reviewStatus]}
                </Tag>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {result.relatedEdges.length ? (
        <div className="mt-12px">
          <Typography.Text type="secondary" className="text-12px!">
            相关关系
          </Typography.Text>
          <ul className="mt-6px mb-0 pl-18px text-13px">
            {result.relatedEdges.map((e, i) => (
              <li key={`${e.fromTitle}-${e.toTitle}-${i}`}>
                {e.fromTitle} —{EDGE_REL_LABEL[e.rel]}→ {e.toTitle}{' '}
                <Tag className="m-0!">
                  {REVIEW_STATUS_LABEL[e.reviewStatus]}
                </Tag>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function VerifyDrawer({
  open,
  target,
  draft,
  systemId,
  docs,
  onClose,
}: {
  open: boolean;
  target: VerifyTarget | null;
  draft: KnowledgeGraphDraft | null;
  systemId: string;
  docs: KnowledgeDocumentMeta[];
  onClose: () => void;
}) {
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [activeQuote, setActiveQuote] = useState<string | null>(null);
  const [docDetail, setDocDetail] = useState<KnowledgeDocumentDetail | null>(
    null,
  );
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);

  const relatedEdges =
    draft && target
      ? draft.graph.edges.filter(
          (e) =>
            target.focusNodeIds.includes(e.from) ||
            target.focusNodeIds.includes(e.to),
        )
      : [];
  const relatedMentions: KnowledgePageMention[] =
    draft && target?.kind !== 'mention'
      ? draft.pageMentions.filter((m) => {
          const title = String(target?.title ?? '');
          return (
            m.label.includes(title) ||
            title.includes(m.label) ||
            relatedEdges.some((e) => {
              const from =
                draft.graph.nodes.find((n) => n.id === e.from)?.title ?? '';
              const to =
                draft.graph.nodes.find((n) => n.id === e.to)?.title ?? '';
              return (
                m.label.includes(from) ||
                m.label.includes(to) ||
                from.includes(m.label) ||
                to.includes(m.label)
              );
            })
          );
        })
      : [];

  const quotes = (target?.evidence ?? [])
    .map((e) => e.quote?.trim())
    .filter(Boolean) as string[];

  const docName = (id: string) =>
    docs.find((d) => d.id === id)?.filename ?? id.slice(0, 8);

  useEffect(() => {
    if (!open || !target) {
      setActiveDocId(null);
      setActiveQuote(null);
      setDocDetail(null);
      setDocError(null);
      return;
    }
    const firstQuote =
      (target.evidence ?? [])
        .map((e) => e.quote?.trim())
        .find((q) => Boolean(q)) ?? null;
    setActiveQuote(firstQuote);
    setActiveDocId(target.sourceDocumentIds[0] ?? null);
  }, [open, target]);

  useEffect(() => {
    if (!open || !activeDocId) {
      setDocDetail(null);
      return;
    }
    let cancelled = false;
    (async () => {
      setDocLoading(true);
      setDocError(null);
      try {
        const detail = await getKnowledgeDocument(systemId, activeDocId);
        if (!cancelled) setDocDetail(detail);
      } catch (err) {
        if (!cancelled) {
          setDocDetail(null);
          setDocError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setDocLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, activeDocId, systemId]);

  const fileUrl =
    activeDocId && systemId
      ? knowledgeDocumentFileUrl(systemId, activeDocId)
      : '';
  const compareText =
    (docDetail?.parsedText || docDetail?.sourceText || '').trim() || '';

  const drawerWidth =
    typeof window !== 'undefined'
      ? Math.min(960, Math.floor(window.innerWidth * 0.92))
      : 960;

  return (
    <Drawer
      title="核验依据"
      width={drawerWidth}
      open={open}
      onClose={onClose}
      destroyOnHidden
      classNames={{ body: 'verify-drawer-body' }}
    >
      {!target ? null : (
        <div className="h-full flex flex-col md:flex-row min-h-0">
          <div className="w-full md:w-360px shrink-0 border-b md:border-b-0 md:border-r border-line overflow-y-auto p-16px">
            <Space direction="vertical" className="w-full" size={14}>
              <div>
                <Typography.Title level={5} className="mt-0! mb-6px!">
                  {target.title}
                </Typography.Title>
                {target.summary ? (
                  <Typography.Paragraph
                    type="secondary"
                    className="mb-0! text-13px!"
                  >
                    {target.summary}
                  </Typography.Paragraph>
                ) : null}
              </div>

              <div>
                <Typography.Text strong>原文摘录</Typography.Text>
                {quotes.length ? (
                  <div className="mt-8px space-y-8px">
                    {quotes.map((q, i) => (
                      <button
                        key={`${i}-${q.slice(0, 20)}`}
                        type="button"
                        className={`block w-full text-left m-0 p-10px rounded-6px border text-13px leading-22px cursor-pointer ${
                          activeQuote === q
                            ? 'border-#1677ff bg-#e6f4ff'
                            : 'border-line bg-#f7f9fb'
                        }`}
                        onClick={() => setActiveQuote(q)}
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                ) : (
                  <Empty
                    className="mt-8px"
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="暂无摘录"
                  />
                )}
              </div>

              <div>
                <Typography.Text strong>来源文档</Typography.Text>
                <div className="mt-8px">
                  {target.sourceDocumentIds.length ? (
                    <Space wrap>
                      {target.sourceDocumentIds.map((id) => (
                        <Button
                          key={id}
                          size="small"
                          type={activeDocId === id ? 'primary' : 'default'}
                          icon={<EyeOutlined />}
                          onClick={() => setActiveDocId(id)}
                        >
                          {docName(id)}
                        </Button>
                      ))}
                    </Space>
                  ) : (
                    <Typography.Text type="secondary">
                      无关联文档
                    </Typography.Text>
                  )}
                </div>
              </div>

              <div>
                <Typography.Text strong>上下游关系</Typography.Text>
                {relatedEdges.length ? (
                  <ul className="mt-8px mb-0 pl-18px text-13px">
                    {relatedEdges.map((e) => {
                      const from =
                        draft?.graph.nodes.find((n) => n.id === e.from)
                          ?.title ?? e.from;
                      const to =
                        draft?.graph.nodes.find((n) => n.id === e.to)?.title ??
                        e.to;
                      return (
                        <li key={e.id} className="mb-6px">
                          {from} —{EDGE_REL_LABEL[e.rel]}→ {to}{' '}
                          <Tag className="m-0!">
                            {REVIEW_STATUS_LABEL[e.reviewStatus]}
                          </Tag>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <Typography.Paragraph
                    type="secondary"
                    className="mt-8px! mb-0!"
                  >
                    无关联关系
                  </Typography.Paragraph>
                )}
              </div>

              <div>
                <Typography.Text strong>页面提及</Typography.Text>
                {relatedMentions.length ? (
                  <ul className="mt-8px mb-0 pl-18px text-13px">
                    {relatedMentions.map((m) => (
                      <li key={m.id} className="mb-6px">
                        {m.label}
                        {m.hintedPath ? (
                          <Typography.Text type="secondary">
                            {' '}
                            · {m.hintedPath}
                          </Typography.Text>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Typography.Paragraph
                    type="secondary"
                    className="mt-8px! mb-0!"
                  >
                    无相关页面提及
                  </Typography.Paragraph>
                )}
              </div>
            </Space>
          </div>

          <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-#fafbfc">
            <div className="px-12px py-8px border-b border-line bg-white shrink-0 flex items-center justify-between gap-8px">
              <Typography.Text strong className="text-13px">
                {activeDocId ? docName(activeDocId) : '选择左侧来源文档对照'}
              </Typography.Text>
              {activeDocId ? (
                <Button
                  type="link"
                  size="small"
                  className="px-0!"
                  href={fileUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  打开原文件
                </Button>
              ) : null}
            </div>

            {activeQuote && docDetail?.previewKind === 'pdf' ? (
              <div className="px-12px py-8px border-b border-line bg-#fffbe6 text-13px leading-20px shrink-0">
                <Typography.Text type="secondary">摘录：</Typography.Text>
                {activeQuote}
              </div>
            ) : null}

            <div className="flex-1 min-h-0 overflow-auto p-12px">
              {!activeDocId ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂无来源文档可对照"
                />
              ) : (
                <Spin spinning={docLoading}>
                  {docError ? (
                    <Alert type="error" showIcon message={docError} />
                  ) : null}
                  {!docLoading && docDetail?.previewKind === 'pdf' ? (
                    <iframe
                      title="verify-pdf"
                      src={fileUrl}
                      className="w-full border-0 rounded-6px bg-white"
                      style={{ height: 'min(70vh, 640px)' }}
                    />
                  ) : null}
                  {!docLoading &&
                  docDetail &&
                  docDetail.previewKind !== 'pdf' ? (
                    compareText ? (
                      <HighlightedText text={compareText} quote={activeQuote} />
                    ) : (
                      <Empty description="尚无解析文本，可打开原文件查看">
                        <Button href={fileUrl} target="_blank" rel="noreferrer">
                          下载原文件
                        </Button>
                      </Empty>
                    )
                  ) : null}
                </Spin>
              )}
            </div>
          </div>
        </div>
      )}
    </Drawer>
  );
}
