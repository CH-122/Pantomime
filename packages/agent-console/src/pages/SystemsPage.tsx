import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Row,
  Space,
  Spin,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ArrowRightOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import type { ConnectedPlatform } from '@pantomime/agent-protocol';
import {
  useSystemContext,
  type ConnectedSystem,
} from '../context/SystemContext';
import { systemPath } from '../navigation';
import { createPlatform, deletePlatform, updatePlatform } from '../platformApi';

export function SystemsPage() {
  const { systems, loading, error, refresh } = useSystemContext();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ConnectedPlatform | null>(null);

  function openCreate() {
    setEditing(null);
    setModalOpen(true);
  }

  function openEdit(system: ConnectedPlatform) {
    setEditing(system);
    setModalOpen(true);
  }

  return (
    <div className="page-scroll w-full">
      <div className="mb-20px flex flex-wrap items-start justify-between gap-12px">
        <div>
          <Typography.Title level={3} style={{ marginBottom: 8 }}>
            对接系统
          </Typography.Title>
          <div className="text-14px text-muted leading-22px max-w-720px">
            管理可嵌入 Agent 的宿主平台。创建后的 platformId
            将用于知识库与运行时会话，创建后不可修改。
          </div>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          新建平台
        </Button>
      </div>

      {error ? (
        <Alert
          className="mb-16px"
          type="error"
          showIcon
          message="加载平台列表失败"
          description={
            <div>
              <div>{error}</div>
              <Typography.Paragraph type="secondary" className="mb-0! mt-8px!">
                若表不存在，请在服务器执行{' '}
                <Typography.Text code>
                  db/init/004_platforms.sql
                </Typography.Text>
              </Typography.Paragraph>
              <Button
                className="mt-8px"
                size="small"
                onClick={() => void refresh()}
              >
                重试
              </Button>
            </div>
          }
        />
      ) : null}

      <Spin spinning={loading}>
        {!loading && systems.length === 0 && !error ? (
          <Card>
            <Empty description="还没有对接平台">
              <Button
                type="primary"
                icon={<PlusOutlined />}
                onClick={openCreate}
              >
                新建第一个平台
              </Button>
            </Empty>
          </Card>
        ) : (
          <Row gutter={[16, 16]}>
            {systems.map((sys) => (
              <Col key={sys.id} xs={24} sm={12} lg={8} xl={6}>
                <SystemCard
                  system={sys}
                  onEdit={() => openEdit(sys)}
                  onDeleted={() => void refresh()}
                />
              </Col>
            ))}
          </Row>
        )}
      </Spin>

      <PlatformFormModal
        open={modalOpen}
        editing={editing}
        onCancel={() => setModalOpen(false)}
        onSaved={async () => {
          setModalOpen(false);
          await refresh();
        }}
      />
    </div>
  );
}

function SystemCard({
  system,
  onEdit,
  onDeleted,
}: {
  system: ConnectedSystem;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);

  async function onDelete() {
    setDeleting(true);
    try {
      await deletePlatform(system.id);
      message.success(`已删除平台 ${system.id}`);
      onDeleted();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Card
      className="h-full"
      styles={{ body: { paddingBottom: 16 } }}
      title={system.name}
      extra={
        <Button
          type="link"
          size="small"
          onClick={() => navigate(systemPath(system.id, 'overview'))}
        >
          进入 <ArrowRightOutlined />
        </Button>
      }
      actions={[
        <Button
          key="enter"
          type="link"
          icon={<ArrowRightOutlined />}
          onClick={() => navigate(systemPath(system.id, 'overview'))}
        >
          进入
        </Button>,
        <Button key="edit" type="link" icon={<EditOutlined />} onClick={onEdit}>
          编辑
        </Button>,
        <Popconfirm
          key="delete"
          title="删除平台？"
          description="仅删除台账记录，不会自动清理该平台下的知识库数据。"
          okText="删除"
          okButtonProps={{ danger: true, loading: deleting }}
          onConfirm={() => void onDelete()}
        >
          <Button type="link" danger icon={<DeleteOutlined />}>
            删除
          </Button>
        </Popconfirm>,
      ]}
    >
      <div className="flex flex-col gap-10px">
        <div>
          <Typography.Text code copyable>
            {system.id}
          </Typography.Text>
        </div>
        {system.baseUrl ? (
          <div className="text-13px text-muted leading-20px break-all">
            {system.baseUrl}
          </div>
        ) : (
          <Tag>未填写 baseUrl</Tag>
        )}
        <div className="text-13px text-muted leading-22px">
          {system.description || '暂无描述'}
        </div>
        <Link
          to={systemPath(system.id, 'overview')}
          className="text-12px text-accent"
        >
          打开知识库与治理 →
        </Link>
      </div>
    </Card>
  );
}

function PlatformFormModal({
  open,
  editing,
  onCancel,
  onSaved,
}: {
  open: boolean;
  editing: ConnectedPlatform | null;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);
  const isEdit = Boolean(editing);

  return (
    <Modal
      title={isEdit ? `编辑平台 · ${editing?.id}` : '新建平台'}
      open={open}
      onCancel={onCancel}
      destroyOnHidden
      afterOpenChange={(visible) => {
        if (visible) {
          form.setFieldsValue(
            editing
              ? {
                  id: editing.id,
                  name: editing.name,
                  baseUrl: editing.baseUrl,
                  description: editing.description,
                }
              : { id: '', name: '', baseUrl: '', description: '' },
          );
        }
      }}
      onOk={() => {
        void form.validateFields().then(async (values) => {
          setSubmitting(true);
          try {
            if (isEdit && editing) {
              await updatePlatform(editing.id, {
                name: values.name,
                baseUrl: values.baseUrl || null,
                description: values.description || null,
              });
              message.success('已保存');
            } else {
              await createPlatform({
                id: values.id,
                name: values.name,
                baseUrl: values.baseUrl || undefined,
                description: values.description || undefined,
              });
              message.success('已创建平台');
            }
            await onSaved();
          } catch (err) {
            message.error(err instanceof Error ? err.message : String(err));
          } finally {
            setSubmitting(false);
          }
        });
      }}
      confirmLoading={submitting}
      okText={isEdit ? '保存' : '创建'}
    >
      <Form form={form} layout="vertical" className="mt-16px">
        <Form.Item
          label="platformId"
          name="id"
          rules={[
            { required: true, message: '请输入 platformId' },
            {
              pattern: /^[a-z][a-z0-9_-]{0,127}$/,
              message: '小写字母开头，仅 a-z / 0-9 / _ / -',
            },
          ]}
          extra="创建后不可修改，需与宿主嵌入配置一致"
        >
          <Input
            placeholder="例如 athena-web"
            disabled={isEdit}
            autoComplete="off"
          />
        </Form.Item>
        <Form.Item
          label="显示名称"
          name="name"
          rules={[{ required: true, message: '请输入名称' }]}
        >
          <Input placeholder="例如 Athena Web" />
        </Form.Item>
        <Form.Item label="Base URL" name="baseUrl">
          <Input placeholder="例如 https://example.com" />
        </Form.Item>
        <Form.Item label="描述" name="description">
          <Input.TextArea rows={3} placeholder="可选说明" />
        </Form.Item>
      </Form>
      {isEdit ? null : (
        <Space direction="vertical" size={4}>
          <Typography.Text type="secondary" className="text-12px!">
            提示：本地 Demo 可填 id=
            <Typography.Text code>pantomime</Typography.Text>
          </Typography.Text>
        </Space>
      )}
    </Modal>
  );
}
