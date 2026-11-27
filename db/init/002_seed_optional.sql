-- 可选种子数据（首次建库时执行；已有数据不会重复插入）
-- athena「加入课程」示例草稿，便于治理台联调

INSERT INTO drafts (
  "platformId",
  "draftId",
  "scanId",
  "createdAt",
  features,
  artifacts
)
SELECT
  'athena',
  'draft-join-course-001',
  'manual-001',
  '2026-11-27T00:00:00.000Z'::timestamptz,
  '[
    {
      "featureId": "course.join_by_code",
      "title": "加入课程",
      "description": "通过班级码加入课程",
      "parameters": {
        "type": "object",
        "properties": { "classCode": { "type": "string" } },
        "required": ["classCode"]
      },
      "enabled": true,
      "source": "human",
      "steps": [
        {
          "stepId": "s1",
          "action": "navigate",
          "route": "/workbench/school-course",
          "sensitivity": "none"
        },
        {
          "stepId": "s2",
          "action": "click",
          "anchor": "join-course-btn",
          "sensitivity": "none"
        },
        {
          "stepId": "s3",
          "action": "fill",
          "anchor": "join-course-code-input",
          "paramBinding": "classCode",
          "sensitivity": "none"
        },
        {
          "stepId": "s4",
          "action": "click",
          "anchor": "join-course-submit",
          "sensitivity": "confirm"
        }
      ]
    }
  ]'::jsonb,
  NULL
WHERE NOT EXISTS (
  SELECT 1
  FROM drafts
  WHERE "platformId" = 'athena'
    AND "draftId" = 'draft-join-course-001'
);
