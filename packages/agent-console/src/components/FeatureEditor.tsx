import type {
  ManifestFeature,
  ManifestStep,
  Sensitivity,
  StepAction,
} from '@pantomime/agent-protocol';

interface FeatureEditorProps {
  feature: ManifestFeature;
  onChange: (next: ManifestFeature) => void;
}

const ACTIONS: StepAction[] = [
  'navigate',
  'click',
  'fill',
  'waitFor',
  'hostInvoke',
  'hover',
];

/** 单个 Feature 的字段与步骤编辑（含路由/锚点，方便本地调试） */
export function FeatureEditor({ feature, onChange }: FeatureEditorProps) {
  function patch(partial: Partial<ManifestFeature>) {
    onChange({ ...feature, ...partial });
  }

  function patchStep(stepId: string, partial: Partial<ManifestStep>) {
    onChange({
      ...feature,
      steps: feature.steps.map((step) =>
        step.stepId === stepId ? { ...step, ...partial } : step,
      ),
    });
  }

  function addStep() {
    const n = feature.steps.length + 1;
    const step: ManifestStep = {
      stepId: `s${n}-${Date.now().toString(36).slice(-4)}`,
      action: 'click',
      sensitivity: 'none',
    };
    patch({ steps: [...feature.steps, step] });
  }

  function removeStep(stepId: string) {
    patch({ steps: feature.steps.filter((s) => s.stepId !== stepId) });
  }

  return (
    <article className="feature-card">
      <div className="feature-grid">
        <div className="field">
          <label>能力 ID</label>
          <input
            value={feature.featureId}
            onChange={(e) => patch({ featureId: e.target.value })}
          />
        </div>
        <div className="field">
          <label>标题</label>
          <input
            value={feature.title}
            onChange={(e) => patch({ title: e.target.value })}
          />
        </div>
        <div className="field full">
          <label>描述</label>
          <textarea
            value={feature.description}
            onChange={(e) => patch({ description: e.target.value })}
          />
        </div>
      </div>

      <div className="checks">
        <label>
          <input
            type="checkbox"
            checked={feature.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />{' '}
          启用
        </label>
        <span className="badge">来源：{feature.source}</span>
        <button type="button" className="btn" onClick={addStep}>
          添加步骤
        </button>
      </div>

      <div className="steps">
        <h3>剧本步骤（可改 route / anchor，保存后即时生效）</h3>
        {feature.steps.map((step, index) => (
          <div className="step step-edit" key={step.stepId}>
            <div className="step-index">#{index + 1}</div>
            <div className="step-body">
              <div className="feature-grid">
                <div className="field">
                  <label>动作</label>
                  <select
                    value={step.action}
                    onChange={(e) =>
                      patchStep(step.stepId, {
                        action: e.target.value as StepAction,
                      })
                    }
                  >
                    {ACTIONS.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>敏感度</label>
                  <select
                    value={step.sensitivity}
                    onChange={(e) =>
                      patchStep(step.stepId, {
                        sensitivity: e.target.value as Sensitivity,
                      })
                    }
                  >
                    <option value="none">无需确认</option>
                    <option value="confirm">需确认</option>
                    <option value="forbid">禁止执行</option>
                  </select>
                </div>
                <div className="field">
                  <label>路由 route</label>
                  <input
                    value={step.route ?? ''}
                    placeholder="/workbench/index/school"
                    onChange={(e) =>
                      patchStep(step.stepId, {
                        route: e.target.value || undefined,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>锚点 anchor</label>
                  <input
                    value={step.anchor ?? ''}
                    placeholder="join-course-btn"
                    onChange={(e) =>
                      patchStep(step.stepId, {
                        anchor: e.target.value || undefined,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>参数绑定</label>
                  <input
                    value={step.paramBinding ?? ''}
                    placeholder="classCode"
                    onChange={(e) =>
                      patchStep(step.stepId, {
                        paramBinding: e.target.value || undefined,
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>hostAction</label>
                  <input
                    value={step.hostAction ?? ''}
                    onChange={(e) =>
                      patchStep(step.stepId, {
                        hostAction: e.target.value || undefined,
                      })
                    }
                  />
                </div>
              </div>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => removeStep(step.stepId)}
              >
                删除步骤
              </button>
            </div>
          </div>
        ))}
      </div>
    </article>
  );
}
