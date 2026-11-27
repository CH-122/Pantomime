import type { ManifestFeature, Sensitivity } from '@athena/agent-protocol';

interface FeatureEditorProps {
  feature: ManifestFeature;
  onChange: (next: ManifestFeature) => void;
}

/** 单个 Feature 的字段与步骤编辑 */
export function FeatureEditor({ feature, onChange }: FeatureEditorProps) {
  function patch(partial: Partial<ManifestFeature>) {
    onChange({ ...feature, ...partial });
  }

  function patchStepSensitivity(stepId: string, sensitivity: Sensitivity) {
    onChange({
      ...feature,
      steps: feature.steps.map((step) =>
        step.stepId === stepId ? { ...step, sensitivity } : step,
      ),
    });
  }

  return (
    <article className="feature-card">
      <div className="feature-grid">
        <div className="field">
          <label>能力 ID</label>
          <input value={feature.featureId} readOnly />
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
      </div>

      <div className="steps">
        <h3>剧本步骤</h3>
        {feature.steps.map((step, index) => (
          <div className="step" key={step.stepId}>
            <div className="step-index">#{index + 1}</div>
            <div className="step-body">
              <strong>
                {step.action}
                {step.anchor ? ` · ${step.anchor}` : ''}
                {step.route ? ` · ${step.route}` : ''}
              </strong>
              <span>
                {step.paramBinding ? `参数：${step.paramBinding} · ` : ''}
                敏感度：
                <select
                  value={step.sensitivity}
                  onChange={(e) =>
                    patchStepSensitivity(
                      step.stepId,
                      e.target.value as Sensitivity,
                    )
                  }
                >
                  <option value="none">无需确认</option>
                  <option value="confirm">需确认</option>
                  <option value="forbid">禁止执行</option>
                </select>
              </span>
            </div>
          </div>
        ))}
      </div>
    </article>
  );
}
