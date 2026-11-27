/**
 * 冒烟：Chat 决策分支（需已发布 athena Manifest）
 * 用法：docker compose up 后先 pnpm smoke:publish，再 pnpm smoke:chat
 */
const baseUrl = process.env.API_BASE_URL ?? 'http://127.0.0.1:8787';

async function chat(message) {
  const res = await fetch(`${baseUrl}/v1/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      platformId: 'athena',
      sessionId: 'smoke',
      message,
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
  'execute =>',
  execute.decision.type,
  execute.decision.featureId,
  execute.decision.confirmRequired,
);

const answer = await chat('今天天气怎么样');
console.log('answer/refuse =>', answer.decision.type, answer.reply);

if (ask.decision.type !== 'ask') throw new Error('期望 ask');
if (execute.decision.type !== 'execute') throw new Error('期望 execute');
console.log('Chat 冒烟通过');
