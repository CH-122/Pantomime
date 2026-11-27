import { useCallback, useEffect, useState } from 'react';
import type { FullDraft, PublishedManifest } from '@athena/agent-protocol';
import {
  createDraft,
  createJoinCourseDraft,
  getPublished,
  listDrafts,
  publishDraft,
  saveDraft,
} from './api';
import { FeatureEditor } from './FeatureEditor';

/** 治理台：Draft 列表 / 剧本编辑 / 发布 */
export function App() {
  const [platformId, setPlatformId] = useState('athena');
  const [drafts, setDrafts] = useState<FullDraft[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<FullDraft | null>(null);
  const [published, setPublished] = useState<PublishedManifest | null>(null);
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
      await refresh();
      setSelectedId(sample.draftId);
      setStatus(`已创建草稿 ${sample.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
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

  async function handlePublish() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      await saveDraft(platformId, draft);
      const result = await publishDraft(platformId, draft.draftId);
      setPublished(result);
      setStatus(`已发布版本 ${result.version}`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const isOkStatus =
    status.startsWith('已发布') ||
    status.startsWith('已保存') ||
    status.startsWith('已创建');

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>操作映射治理台</h1>
          <p>审核草稿、编辑剧本，并发布为运行时 Manifest。</p>
        </div>
        <div className="toolbar">
          <input
            value={platformId}
            onChange={(e) => setPlatformId(e.target.value)}
            onBlur={() => void refresh()}
            placeholder="平台 ID"
          />
          <button className="btn" disabled={busy} onClick={() => void refresh()}>
            刷新
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={() => void handleCreateSample()}
          >
            新建「加入课程」草稿
          </button>
          <button
            className="btn"
            disabled={busy || !draft}
            onClick={() => void handleSave()}
          >
            保存
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || !draft}
            onClick={() => void handlePublish()}
          >
            发布
          </button>
        </div>
      </header>

      <div className="layout">
        <aside className="panel">
          <h2>草稿列表</h2>
          {drafts.length === 0 ? (
            <div className="empty">暂无草稿，可先新建示例。</div>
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
                    {item.features.length} 个能力 · {item.createdAt.slice(0, 10)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </aside>

        <main className="panel">
          <h2>能力 / 剧本</h2>
          {!selected ? (
            <div className="empty">请选择一个草稿进行编辑。</div>
          ) : (
            <>
              {selected.features.map((feature, index) => (
                <FeatureEditor
                  key={feature.featureId}
                  feature={feature}
                  onChange={(next) => {
                    const features = selected.features.slice();
                    features[index] = next;
                    setDraft({ ...selected, features });
                  }}
                />
              ))}
            </>
          )}

          {published ? (
            <section className="published">
              <h2>
                已发布
                <span className="badge">v{published.version}</span>
              </h2>
              <div className="empty">
                {published.features.map((f) => f.featureId).join(', ')} · 发布人{' '}
                {published.publishedBy} · {published.publishedAt}
              </div>
            </section>
          ) : null}
        </main>
      </div>

      <div className={`status${error ? ' error' : isOkStatus ? ' ok' : ''}`}>
        {error ?? status}
      </div>
    </div>
  );
}
