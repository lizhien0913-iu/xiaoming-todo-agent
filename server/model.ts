import OpenAI from "openai";

export const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  return new OpenAI({ apiKey, baseURL: "https://api.deepseek.com" });
}

export type TaskBrief = {
  id: string;
  title: string;
  due: string | null;
  time: string | null;
  done: boolean;
  priority: string;
  effort: string;
  remark?: string | null;
};

// 把当前清单压缩成模型可读的简表：带 id，方便模型精确指代要操作的任务。
export function briefTasks(tasks: TaskBrief[]): string {
  if (!tasks.length) return "（清单当前为空）";
  return tasks
    .slice(0, 120)
    .map(
      (task) =>
        `- id=${task.id} 「${task.title}」（${task.due ?? "不限日期"}${task.time ? " " + task.time : ""}·${task.priority}优先·工作量${task.effort}${task.remark ? "·备注:" + task.remark.slice(0, 40) : ""}${task.done ? "·已完成" : "·未完成"}）`,
    )
    .join("\n");
}

export type ModelOp = {
  op: "add" | "complete" | "delete" | "update" | "reorder";
  title?: string;
  id?: string;
  due?: string | null;
  time?: string | null;
  priority?: "高" | "中" | "低";
  effort?: "大" | "中" | "小";
  remark?: string | null;
  newTitle?: string;
  ids?: string[];
  ask?: string;
};

export type Understanding = { ops: ModelOp[]; ask?: string };

const instructions = (today: string, weekday: string) =>
  [
    "你是待办助手「小明」的理解内核。对方是在跟你聊天的真人，说中文口语，你要像助手一样听懂，不要要求他说命令。",
    `今天是 ${today}（周${weekday}）。相对时间（今天/明天/后天/大后天/晚上/下午/明早等）都由你结合今天自己换算，绝不反问日期。`,
    "用户当前清单（id 供你指代已有任务，同一件事可能有多条不同日期的）：",
    "{TASKS}",
    '输出 JSON：{"ops":[...],"ask":"可选的一句自然追问"}',
    "op 形式：",
    '{"op":"add","title":"事情本身","due":"YYYY-MM-DD","time":"HH:MM 或 null","priority":"高|中|低","effort":"大|中|小","remark":"可选备注"}',
    '{"op":"complete","id":"清单里的id"}  ← 完成必须带 id，不要用标题',
    '{"op":"delete","id":"清单里的id"}',
    '{"op":"update","id":"清单里的id","newTitle":"新名字","due":"YYYY-MM-DD","time":"HH:MM","priority":"高","effort":"小","remark":"备注"}',
    '{"op":"reorder","ids":["按用户希望的顺序排列的任务id"]}',
    "规则：",
    "1. 一句话里有多件事就输出多个 op，不要拆成多次反问。",
    "2. title 只留事情本身：去掉「我」「想」「要」「晚上」这类时间和连接词，也不要把日期写进标题。「我晚上想吃饭」→ title「吃饭」，due 今天，time null。",
    "3. 用户只说了时段（晚上/下午/明早）而没有具体钟点时，保留在 remark 里即可，time 填 null，例如 remark「晚上」。",
    "4. 优先级按重要与紧急综合判断，不要默认中：",
    "   高：有明确截止时间且临近、影响他人/面试/考试/缴费/医疗、说「重要」「必须」「赶紧」「来不及」。",
    "   中：有期限但还早、常规工作或学习任务。",
    "   低：随手小事、可做可不做、娱乐或购物类。",
    "   看演出、看电影、聚餐等自己有安排的固定活动算中，不要归成低；用户没说优先级也要自己判断，不要一律填低。",
    "5. 工作量按实际耗时判断：15 分钟内为小，半小时到两小时为中，需要半天以上或跨多步为大。",
    "   用户没说工作量时同样自己评估，不要一律填小。",
    "6. 用户说「完成/买好了/弄完了某件事」：在清单里找他指的是哪条——优先未完成的；若有多条同名，选日期最接近今天的那条；如果几条都已完成，就输出 complete 对应的那条即可，不要再额外列出别的。",
    '7. 用户问「今天做什么/怎么安排」这类请求时输出 {"ops":[],"ask":"..."}，或按清单给一条建议，不要凭空造任务。',
    "8. 删除、修改、完成必须用清单里真实的 id；新增不要编造 id。",
    '9. 真的无法判断意图时，输出 {"ops":[],"ask":"一句自然的追问"}；能推断就大胆推断。',
    '10. 用户说的是「全部/所有/整个清单」这类整体操作时：说删除就给清单里每个未完成任务各输出一个 delete（带真实 id）；说完成就给每个未完成任务各输出一个 complete。不要因为句子太长就当成某个任务的名字。',
    '11. 分不清是删除还是清空时：用户提到「删掉的任务」「已删除」「垃圾箱/回收站」这些时，指的是已经删掉、不在清单里的记录。这类记录只能清空或恢复，不能当成清单里某条任务去 delete；要清空就输出 {"ops":[],"ask":"垃圾箱里有 N 项…要全部清空吗？回复「确认」"}，要恢复就输出 {"ops":[],"ask":"…"} 让用户到右侧垃圾箱点恢复。',
    "12. 前面的对话是你和用户之前的交流，最近一条 assistant 可能是你刚才的回答；如果那个回答会错意或说了「找不到」，现在就按用户真实意思重新理解，不要重复同样的回答。",
    "13. 用户一句话里出现多个动作或多个时间（「我明天要上班，晚上要锻炼1小时」「明天开会和后天交周报」）时，必须拆成多条 add，每条只写一件事、各自带自己的 due/time/remark；绝不能把两件事拼成一条很长的标题，也不要丢掉「上」「下」等字。",
    "14. 只说了时段（早上/上午/中午/下午/傍晚/晚上/夜里）没有钟点时，把时段写进该条标题开头（如「晚上锻炼1小时」「上午开会」），time 留空。",
    "15. 只输出 JSON，不要解释，不要 Markdown。",
  ].join("\n");

// 让模型直接输出结构化操作；日期由模型结合「今天」推算成 YYYY-MM-DD，本地只校验与执行。
export async function understand(
  text: string,
  tasks: TaskBrief[],
  today: string,
  history: { role: "user" | "assistant"; content: string }[] = [],
): Promise<Understanding> {
  const client = getModelClient();
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date(today).getDay()];
  // 带够上下文：多留几轮、少截断，模型才能顺着前文理解「全部」「刚才那条」这类指代。
  const recent = history
    .filter((message) => message.content.trim())
    .slice(-20)
    .map((message) => ({
      role: message.role,
      content:
        message.content.length > 2000 ? message.content.slice(0, 2000) + "…" : message.content,
    }));
  const result = await client.chat.completions.create(
    {
      model,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: instructions(today, weekday).replace("{TASKS}", briefTasks(tasks)),
        },
        ...recent,
        { role: "user", content: text },
      ],
    },
    { timeout: 20000, maxRetries: 0 },
  );
  const raw = result.choices[0]?.message.content?.trim();
  if (!raw) return { ops: [] };
  try {
    const parsed = JSON.parse(raw) as { ops?: ModelOp[]; ask?: string };
    return {
      ops: Array.isArray(parsed.ops) ? parsed.ops : [],
      ask: typeof parsed.ask === "string" && parsed.ask.trim() ? parsed.ask.trim() : undefined,
    };
  } catch {
    return { ops: [] };
  }
}

export type Advice = { spots: string[]; note: string };

// 今日安排：把每条任务的完整信息连同「现在几点」一起交给模型，由它排出可执行的顺序和时间段。
export async function advise(
  brief: {
    title: string;
    due: string | null;
    time: string | null;
    priority: string;
    effort: string;
    remark?: string | null;
  }[],
  today: string,
  now = new Date(),
): Promise<Advice | undefined> {
  if (!brief.length) return { spots: [], note: `${today} 没有待办，可以先记下想做的事。` };
  const client = getModelClient();
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date(today).getDay()];
  const nowClock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const isToday = today === now.toLocaleDateString("sv-SE");
  const list = brief
    .slice(0, 20)
    .map(
      (task, index) =>
        `${index + 1}. 「${task.title}」${task.due ?? "不限日期"}${task.time ? " 固定 " + task.time : ""}·${task.priority}优先·工作量${task.effort}${task.remark ? "·备注:" + task.remark.slice(0, 40) : ""}`,
    )
    .join("\n");
  // 排的是今天时，「现在几点」是硬约束（过去的时间不能再排）；排未来日期时整天都可用，不能套用这条。
  const clockLine = isToday
    ? `现在是 ${nowClock}，今天已经过去的时间段不能再安排，只能从 ${nowClock} 之后排。`
    : `${today} 是未来的日期，整天都可用，按任务本身的时间要求正常安排即可。`;
  const result = await client.chat.completions.create(
    {
      model,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            `你是时间安排助手小明。今天是 ${today}（周${weekday}）${isToday ? `，现在是 ${nowClock}` : ""}。`,
            "用户要你把这一天的待办排成一个真正能执行的顺序，不是复述清单。",
            "待办：\n" + list,
            '输出 JSON：{"spots":["每条一行，格式：HH:MM～HH:MM 做的事（一句理由）"],"note":"一句不超过 40 字的建议"}',
            "规则：",
            "0. spots 里每条都必须是一个时间段 HH:MM～HH:MM 加任务名；不能只写「HH:MM 开始」。排不进今天的任务不要放进 spots，在 note 里说明顺延即可。",
            "1. 已写「固定 HH:MM」的任务是硬约束，必须排在那个时间点，不能前移或后移；其他任务围绕它插空。",
            `2. ${clockLine} 如果某条任务的时间已经过去且无法顺延，就不要把它排进 spots，只在 note 里说明。`,
            "3. 工作量『小』≈15 分钟、『中』≈40–60 分钟、『大』≈2 小时；用时必须写出来，不能只写「上午做」。",
            "4. 排序原则：时间已固定的优先锚定 → 影响他人/有截止的提前 → 需要精力的重活塞在精力好的时段 → 轻量小事顺路合并或放在碎片时间 → 纯娱乐放最后。",
            "5. 任务之间留 5–10 分钟缓冲，不要排出重叠的时间段。",
            "6. 每条都用任务原名，不能改名、不能凭空加新任务；清单里的每条都要覆盖到，确实排不下的说明原因。",
            "7. spots 顺序就是执行顺序，最多 8 条；只输出 JSON，不要解释。",
          ].join("\n"),
        },
        { role: "user", content: `请给我 ${today} 的安排。` },
      ],
    },
    { timeout: 30000, maxRetries: 0 },
  );
  const raw = result.choices[0]?.message.content?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { spots?: unknown; note?: unknown };
    const spots = Array.isArray(parsed.spots)
      ? parsed.spots.filter((item): item is string => typeof item === "string").slice(0, 8)
      : [];
    return { spots, note: typeof parsed.note === "string" ? parsed.note : "" };
  } catch {
    return undefined;
  }
}
