/**
 * 冒烟：Chat 决策分支
 * - 无 snapshot → v1 execute
 * - 有 snapshot → v2 act
 * 用法：docker compose up 后先 pnpm smoke:publish，再 pnpm smoke:chat
 */
const baseUrl = process.env.API_BASE_URL ?? 'http://127.0.0.1:8787';

async function chat(message, context) {
  const res = await fetch(`${baseUrl}/v1/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      platformId: 'pantomime',
      sessionId: 'smoke',
      message,
      context,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

const ask = await chat('帮我加入课程');
console.log('缺参 ask =>', ask.decision.type, ask.reply);

const execute = await chat('帮我加入课程，班级码 889900');
console.log(
  'v1 execute =>',
  execute.decision.type,
  execute.decision.featureId,
  execute.decision.confirmRequired,
);

const snapshot = {
  route: '/workbench/index/school',
  title: '校本课程',
  fingerprint: 'smoke',
  tree: [
    { uid: 'u1', role: 'button', name: '加入课程' },
    { uid: 'u2', role: 'textbox', name: '请输入班级码', value: '' },
    { uid: 'u3', role: 'button', name: '提交' },
  ],
};

const actFill = await chat('帮我加入课程，班级码 889900', {
  currentRoute: snapshot.route,
  snapshot,
  args: {},
  loop: { turn: 0, history: [] },
});
console.log(
  'v2 act fill =>',
  actFill.decision.type,
  actFill.decision.act?.action,
  actFill.decision.act?.uid,
);

const answer = await chat('今天天气怎么样');
console.log('answer/refuse =>', answer.decision.type, answer.reply);

const describe = await chat('当前页面有什么内容', {
  currentRoute: snapshot.route,
  snapshot,
  loop: { turn: 0, history: [] },
});
console.log(
  'describe_page =>',
  describe.decision.type,
  String(describe.reply).slice(0, 80),
);

if (ask.decision.type !== 'ask') throw new Error('期望 ask');
if (execute.decision.type !== 'execute') throw new Error('期望 execute');
if (actFill.decision.type !== 'act') throw new Error('期望 act');
if (actFill.decision.act?.action !== 'fill') throw new Error('期望先 fill 班级码');
if (actFill.decision.act?.uid !== 'u2') throw new Error('期望 uid=u2');
if (describe.decision.type !== 'answer') throw new Error('期望 describe → answer');
if (!String(describe.reply).includes('可点击')) {
  throw new Error('描述页回复应包含可点击控件');
}
console.log('Chat 冒烟通过');
