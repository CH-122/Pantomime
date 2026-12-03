import { useCallback, useEffect, useState } from 'react';
import type {
  FullDraft,
  ManifestFeature,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import {
  createDraft,
  createJoinCourseDraft,
  getPublished,
  listDrafts,
  putPublished,
  saveAndPublishDraft,
  saveDraft,
} from '../api';
import type { ConnectedSystem } from '../context/SystemContext';
import { FeatureEditor } from '../components/FeatureEditor';

type EditMode = 'draft' | 'published';

interface ManifestPageProps {
  system: ConnectedSystem;
}

/** 某系统下的能力剧本：草稿 / 已发布均可编辑；本地可直接覆盖已发布 */
export function ManifestPage({ system }: ManifestPageProps) {
  const platformId = system.id;

  const [mode, setMode] = useState<EditMode>('published');
  const [drafts, setDrafts] = useState<FullDraft[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<FullDraft | null>(null);
  const [published, setPublished] = useState<PublishedManifest | null>(null);
  const [publishedFeatures, setPublishedFeatures] = useState<ManifestFeature[]>(
    [],
  );
  const [status, setStatus] = useState<string>('就绪');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selected = draft ?? drafts.find((d) => d.draftId === selectedId) ?? null;

  const refresh = useCallback(
    async (nextPlatformId = platformId) => {
      setBusy(true);
      setError(null);
      try {
        const [nextDrafts, nextPublished] = await Promise.all([
          listDrafts(nextPlatformId),
          getPublished(nextPlatformId).catch(() => null),
        ]);
        setDrafts(nextDrafts);
        setPublished(nextPublished);
        setPublishedFeatures(
          nextPublished ? structuredClone(nextPublished.features) : [],
        );
        setSelectedId((prev) => {
          if (prev && nextDrafts.some((d) => d.draftId === prev)) return prev;
          return nextDrafts[0]?.draftId ?? null;
        });
        setDraft((prev) => {
          if (!prev) return null;
          const latest = nextDrafts.find((d) => d.draftId === prev.draftId);
          return latest ?? null;
        });
        setStatus(
          `已加载 ${nextDrafts.length} 个草稿` +
            (nextPublished ? ` · 已发布 v${nextPublished.version}` : ''),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setStatus('加载失败');
      } finally {
        setBusy(false);
      }
    },
    [platformId],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!selectedId) {
      setDraft(null);
      return;
    }
    const found = drafts.find((d) => d.draftId === selectedId);
    if (found) setDraft(structuredClone(found));
  }, [selectedId, drafts]);

  async function handleCreateSample() {
    setBusy(true);
    setError(null);
    try {
      const sample = createJoinCourseDraft(platformId);
      await createDraft(platformId, sample);
      setMode('draft');
      await refresh();
      setSelectedId(sample.draftId);
      setStatus(`已创建草稿 ${sample.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveDraft() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      await saveDraft(platformId, draft);
      await refresh();
      setStatus(`已保存草稿 ${draft.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAndPublish() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const result = await saveAndPublishDraft(platformId, draft);
      setPublished(result);
      setPublishedFeatures(structuredClone(result.features));
      setStatus(`已保存并发布 v${result.version}`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePublished() {
    if (publishedFeatures.length === 0) {
      setError('没有可保存的已发布能力');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await putPublished(platformId, publishedFeatures);
      setPublished(result);
      setPublishedFeatures(structuredClone(result.features));
      setStatus(`已覆盖保存已发布 v${result.version}（本地即时生效，未升版本）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLoadPublishedToDraft() {
    if (!published) {
      setError('当前没有已发布 Manifest');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sample: FullDraft = {
        platformId,
        draftId: `from-published-${Date.now()}`,
        scanId: published.basedOnScanId ?? 'from-published',
        createdAt: new Date().toISOString(),
        features: structuredClone(published.features),
      };
      await createDraft(platformId, sample);
      setMode('draft');
      await refresh();
      setSelectedId(sample.draftId);
      setStatus(`已从已发布复制为草稿 ${sample.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const isOkStatus =
    status.startsWith('已发布') ||
    status.startsWith('已保存') ||
    status.startsWith('已创建') ||
    status.startsWith('已覆盖') ||
    status.startsWith('已从');

  const editingFeatures =
    mode === 'published' ? publishedFeatures : selected?.features ?? [];

  return (
    <div className="manifest-page page-scroll">
      <header className="page-header manifest-header">
        <div>
          <h1>
            能力剧本
            <span className="badge">{system.name}</span>
          </h1>
          <p>
            编辑并发布本系统（<code>{platformId}</code>
            ）的 Manifest。本地可直接覆盖已发布，无需反复发版。
          </p>
        </div>
        <div className="toolbar">
          <button className="btn" disabled={busy} onClick={() => void refresh()}>
            刷新
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={() => void handleCreateSample()}
          >
            新建加课草稿
          </button>
          {mode === 'draft' ? (
            <>
              <button
                className="btn"
                disabled={busy || !draft}
                onClick={() => void handleSaveDraft()}
              >
                保存草稿
              </button>
              <button
                className="btn btn-primary"
                disabled={busy || !draft}
                onClick={() => void handleSaveAndPublish()}
              >
                保存并发布
              </button>
            </>
          ) : (
            <>
              <button
                className="btn btn-primary"
                disabled={busy || publishedFeatures.length === 0}
                onClick={() => void handleSavePublished()}
              >
                保存到已发布
              </button>
              <button
                className="btn"
                disabled={busy || !published}
                onClick={() => void handleLoadPublishedToDraft()}
              >
                复制为草稿
              </button>
            </>
          )}
        </div>
      </header>

      <div className="mode-tabs">
        <button
          type="button"
          className={`mode-tab${mode === 'published' ? ' active' : ''}`}
          onClick={() => setMode('published')}
        >
          编辑已发布{published ? ` (v${published.version})` : ''}
        </button>
        <button
          type="button"
          className={`mode-tab${mode === 'draft' ? ' active' : ''}`}
          onClick={() => setMode('draft')}
        >
          编辑草稿
        </button>
      </div>

      <div className="layout">
        <aside className="panel">
          {mode === 'draft' ? (
            <>
              <h2>草稿列表</h2>
              {drafts.length === 0 ? (
                <div className="empty">暂无草稿，可新建或从已发布复制。</div>
              ) : (
                <div className="list">
                  {drafts.map((item) => (
                    <button
                      key={item.draftId}
                      className={`list-item${item.draftId === selectedId ? ' active' : ''}`}
                      onClick={() => setSelectedId(item.draftId)}
                    >
                      <strong>{item.draftId}</strong>
                      <span>
                        {item.features.length} 个能力 ·{' '}
                        {item.createdAt.slice(0, 10)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <h2>已发布</h2>
              {published ? (
                <div className="empty">
                  版本 v{published.version}
                  <br />
                  发布人 {published.publishedBy}
                  <br />
                  {published.publishedAt}
                  <br />
                  <br />
                  修改右侧步骤后点「保存到已发布」，宿主助手立刻用新剧本。
                </div>
              ) : (
                <div className="empty">
                  尚无已发布。可先「新建加课草稿」再「保存并发布」。
                </div>
              )}
            </>
          )}
        </aside>

        <main className="panel">
          <h2>能力 / 剧本</h2>
          {editingFeatures.length === 0 ? (
            <div className="empty">
              {mode === 'draft'
                ? '请选择一个草稿进行编辑。'
                : '暂无已发布内容可编辑。'}
            </div>
          ) : (
            editingFeatures.map((feature, index) => (
              <FeatureEditor
                key={`${feature.featureId}-${index}`}
                feature={feature}
                onChange={(next) => {
                  if (mode === 'published') {
                    const features = publishedFeatures.slice();
                    features[index] = next;
                    setPublishedFeatures(features);
                    return;
                  }
                  if (!selected) return;
                  const features = selected.features.slice();
                  features[index] = next;
                  setDraft({ ...selected, features });
                }}
              />
            ))
          )}
        </main>
      </div>

      <div className={`status${error ? ' error' : isOkStatus ? ' ok' : ''}`}>
        {error ?? status}
      </div>
    </div>
  );
}
