import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Alert, Button, Empty, Spin, Splitter, Tag, Typography } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { MarkdownView } from '../components/MarkdownView';
import { useSystemContext } from '../context/SystemContext';
import {
  getKnowledgeDocument,
  knowledgeDocumentFileUrl,
  type KnowledgeDocumentDetail,
} from '../knowledgeApi';
import { systemPath } from '../navigation';

export function DocumentPreviewPage() {
  const { systemId = '', documentId = '' } = useParams();
  const { getSystem } = useSystemContext();
  const system = getSystem(systemId);

  const [doc, setDoc] = useState<KnowledgeDocumentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!systemId || !documentId) return;
      setLoading(true);
      setError(null);
      try {
        const detail = await getKnowledgeDocument(systemId, documentId);
        if (!cancelled) setDoc(detail);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [systemId, documentId]);

  const fileUrl = useMemo(
    () =>
      systemId && documentId
        ? knowledgeDocumentFileUrl(systemId, documentId)
        : '',
    [systemId, documentId],
  );

  if (!system) {
    return (
      <Alert
        type="warning"
        message="未找到系统"
        action={
          <Link to="/">
            <Button size="small">返回列表</Button>
          </Link>
        }
      />
    );
  }

  return (
    <div className="page-fill w-full">
      <div className="mb-12px shrink-0 flex flex-wrap items-center justify-between gap-12px">
        <div className="min-w-0">
          <Link to={systemPath(system.id, 'requirements')}>
            <Button type="link" icon={<ArrowLeftOutlined />} className="pl-0!">
              返回文档
            </Button>
          </Link>
          <Typography.Title level={4} className="mb-0! mt-0!">
            文档预览 {doc ? <Tag color="blue">{doc.filename}</Tag> : null}
          </Typography.Title>
          <Typography.Text type="secondary">
            左侧源文件阅读视图 · 右侧解析结果 · 面板可拖拽 / 收起
          </Typography.Text>
        </div>
      </div>

      {error ? (
        <Alert
          className="mb-12px shrink-0"
          type="error"
          showIcon
          message={error}
        />
      ) : null}

      {loading ? (
        <div className="flex-1 min-h-0 flex items-center justify-center">
          <Spin tip="加载文档…" />
        </div>
      ) : doc ? (
        <Splitter className="flex-1 min-h-0 border border-line rounded-8px bg-white overflow-hidden">
          <Splitter.Panel defaultSize="50%" min="20%" collapsible>
            <PanelShell title="源文件">
              <SourcePane doc={doc} fileUrl={fileUrl} />
            </PanelShell>
          </Splitter.Panel>
          <Splitter.Panel defaultSize="50%" min="20%" collapsible>
            <PanelShell title="解析结果">
              {doc.parsedText ? (
                <MarkdownView content={doc.parsedText} />
              ) : (
                <Empty
                  className="mt-48px"
                  description="尚无解析文本（可能仍在处理或解析失败）"
                />
              )}
            </PanelShell>
          </Splitter.Panel>
        </Splitter>
      ) : null}
    </div>
  );
}

function PanelShell({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="h-full min-h-0 flex flex-col">
      <div className="px-12px py-8px border-b border-line bg-#fafafa font-500 text-13px shrink-0">
        {title}
      </div>
      <div className="flex-1 min-h-0 overflow-auto">{children}</div>
    </div>
  );
}

function SourcePane({
  doc,
  fileUrl,
}: {
  doc: KnowledgeDocumentDetail;
  fileUrl: string;
}) {
  if (doc.previewKind === 'pdf') {
    return (
      <iframe
        title="pdf-source"
        src={fileUrl}
        className="w-full h-full min-h-520px border-0"
      />
    );
  }

  if (doc.previewKind === 'text' && doc.sourceText) {
    return <MarkdownView content={doc.sourceText} />;
  }

  return (
    <div className="p-24px">
      <Empty description="当前格式不便在线预览源文件">
        <Button href={fileUrl} target="_blank" rel="noreferrer">
          下载原文件
        </Button>
      </Empty>
    </div>
  );
}
