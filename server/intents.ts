import { dayKey, daySchema, fields, type Fields, type Changes } from "../shared/tasks.ts";

export type Action =
  | { kind: "addMany"; inputs: Fields[] }
  | { kind: "deleteMany"; targets: string[] }
  | { kind: "completeMany"; targets: string[] }
  | { kind: "create"; input: Fields }
  | { kind: "child"; target: string; input: Fields }
  | { kind: "edit"; target: string; id?: string; patch: Changes }
  | { kind: "delete" | "status"; target: string; id?: string; direct?: boolean }
  | { kind: "reorder"; ids: string[] }
  | { kind: "arrange"; day?: string }
  | { kind: "list"; day?: string; filter?: "open" | "done" | "late" }
  | { kind: "trash" }
  | { kind: "batch"; steps: Action[] }
  | { kind: "undo" }
  | { kind: "help"; answer: string; ask?: boolean }
  | { kind: "unknown" };
export const datePattern =
  /\d{4}-\d{2}-\d{2}|大后天|昨天|前天|今天|明天|后天|(?:上周|下周|本周|这周|星期|周)[一二三四五六日天]/;
export function resolveDay(token: string, now: Date) {
  if (/^\d/.test(token)) return daySchema.safeParse(token).success ? token : undefined;
  const result = new Date(now);
  const relative: Record<string, number> = {
    前天: -2,
    昨天: -1,
    今天: 0,
    明天: 1,
    后天: 2,
    大后天: 3,
  };
  let delta: number | undefined = relative[token];
  if (delta === undefined) {
    const index = "一二三四五六日".indexOf(token.at(-1)!.replace("天", "日"));
    if (index < 0) return;
    const weekday = (now.getDay() + 6) % 7;
    delta = index - weekday;
    if (token.startsWith("上周")) delta -= 7;
    else if (token.startsWith("下周")) delta += 7;
    else if (delta < 0 && !/^(本周|这周)/.test(token)) delta += 7;
  }
  result.setDate(result.getDate() + delta);
  return dayKey(result);
}
const help = (answer: string): Action => ({ kind: "help", answer });
// 把「吃饭、睡觉和健身」这类列举拆成多个目标；去除空项与句末语气词。
export function splitTargets(raw: string): string[] {
  return raw
    .split(/以及|还有|、|[，,；;](?!\s*(?:备注|备忘|加个备注|加备注))|和(?=\S)/)
    .map((part) =>
      part
        .replace(/^(?:还要|还|再|然后|顺便|另外)\s*/, "")
        .replace(/^[的\s]+|[的\s]+$/g, "")
        .trim(),
    )
    .filter(Boolean);
}
function createIntent(raw: string, now: Date): Action {
  const priority = raw.match(/优先级[：:为是]?\s*([高中低])|([高中低])优先级?/),
    effort = raw.match(/工作量[：:为是]?\s*([小中大])/);
  let title = raw
    .replace(priority?.[0] ?? "\u0000", "")
    .replace(effort?.[0] ?? "\u0000", "")
    .trim();
  const date = title.match(datePattern);
  // 「晚上想吃饭」这类只有时段没有钟点的，保留顺序和时段，作为备注而不是编造一个具体时间。
  const period = title.match(/(?:^|在|的)(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)/);
  let remark: string | undefined;
  const clock = title.match(
    /(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})(?:点(?:钟)?(半|一刻|三刻|\d{1,2}分?)?|[:：](\d{2}))/,
  );
  let time: string | undefined;
  if (clock) {
    const number = clock[2].replace("两", "二");
    const digits = "零一二三四五六七八九";
    let hour = /^\d+$/.test(number)
      ? Number(number)
      : number.includes("十")
        ? (digits.indexOf(number.split("十")[0]) || 1) * 10 + digits.indexOf(number.split("十")[1])
        : digits.indexOf(number);
    const minute = clock[4]
      ? Number(clock[4])
      : clock[3] === "半"
        ? 30
        : clock[3] === "一刻"
          ? 15
          : clock[3] === "三刻"
            ? 45
            : parseInt(clock[3] || "0", 10);
    if ((clock[1] && hour > 12) || hour > 23 || minute > 59)
      return help("这个时间不明确，请用 15:30 这样的格式。");
    if ((/下午|傍晚|晚上/.test(clock[1] ?? "") && hour < 12) || (clock[1] === "中午" && hour <= 6))
      hour += 12;
    if (clock[1] === "凌晨" && hour === 12) hour = 0;
    time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    title = title.replace(clock[0], "");
  } else if (period) {
    // 「晚上吃饭」：时段提到标题前面，读起来更像一条待办；「晚上想吃饭」清掉残留的「想」。
    remark = period[1].replace(/^今/, "").replace(/^明/, "");
    const rest = title
      .replace(period[1], "")
      .trim()
      .replace(/^(?:我)?\s*(?:想要|想|打算|准备|要|需要|得)\s*/, "");
    title = `${remark}${rest}`;
  }
  const due = date && resolveDay(date[0], now);
  if (due && due < dayKey(now))
    return help(`${date![0]}已经过去了，没有新增任务。请换成今天或之后的日期。`);
  if (date && !due) return help("这个日期不存在。请使用有效日期，例如 2027-01-15。");
  if (date)
    title = title.replace(
      new RegExp(`(?:截止(?:到)?|到期日[：:]?)?${date[0]}(?:之前|以前|前|到期)?`),
      "",
    );
  title = title
    .replace(
      /^(?:帮我记一下|帮我记下|再记一条|记一下|记下|记录一下|记录|提醒我|添加(?:待办|任务)?|新增(?:待办|任务)?)[：:，,\s]*/,
      "",
    )
    .replace(/^[，,、\s]*(?:我(?:需要|想要|得|要|想)?|需要|得|要)?(?:把)?|[，,、。\s]+$/g, "")
    .trim();
  // 标题和备注里的空隙统一收掉：「晚上 吃饭」→「晚上吃饭」。
  title = title.replace(/\s{2,}/g, " ").replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, "$1");
  const parsed = fields.safeParse({
    title,
    ...(time ? { time } : {}),
    ...(period && !time ? { remark } : {}),
    ...(due ? { due } : {}),
    ...(priority ? { priority: priority[1] || priority[2] } : {}),
    ...(effort ? { effort: effort[1] } : {}),
  });
  return parsed.success
    ? { kind: "create", input: parsed.data }
    : help(title ? "标题最多 200 个字符，请缩短后再发。" : "想记什么事？例如：帮我记一下买牛奶。");
}
export const guidance =
  "试试「帮我记一下明天交周报，优先级高」「我有哪些任务？」「牛奶买好了」或「取快递这条删掉吧」。也可以直接操作右侧清单。";
export function interpret(raw: string, now: Date): Action {
  const text = raw
    .trim()
    .replace(/[。！!？?]+$/, "")
    .trim();
  let match: RegExpMatchArray | null;
  // 用户问「某天有没有待办/安排」时也直接查看，不要交给模型闲聊。
  if (
    (match = text.match(
      /^(?:(?:查|查看|看看)(?:一下|下)?)?(.+?)(?:那天|这天|当日)?(?:有|有没有|有哪些)?(?:什么|怎么|该怎么)?(?:待办|任务|安排|计划)(?:吗|么|呢)?$/,
    )) &&
    (match[1].match(datePattern)?.[0] || /那天|这天/.test(text)) &&
    // 「明天的任务删掉」是删除操作，不能被当成查看。
    !/(?:删除|删掉|删了|移除|完成|改|备注|新增|添加)/.test(text)
  ) {
    const day = resolveDay(match[1].match(datePattern)?.[0] ?? "今天", now);
    if (!day) return help("这个日期不存在。请使用有效日期，例如 2027-01-15。");
    return { kind: "list", day, filter: "open" };
  }
  // 「查已完成」「查清单」「查今天的清单」「查看明天待办」「查一下后天已完成」都说同一种查看。
  if ((match = text.match(/^(?:查看|查)(?:一下|下)?(.*?)的?(清单|待办|已完成|完成)$/))) {
    const when = match[1].match(datePattern)?.[0];
    const day = when ? resolveDay(when, now) : undefined;
    if (when && !day) return help("这个日期不存在。请使用有效日期，例如 2027-01-15。");
    return {
      kind: "list",
      day,
      filter: /^(待办|完成)$/.test(match[2])
        ? match[2] === "待办"
          ? "open"
          : "done"
        : match[2] === "已完成"
          ? "done"
          : undefined,
    };
  }
  if (/^(撤销删除|撤销上次删除|恢复刚删的任务|撤销)$/.test(text)) return { kind: "undo" };
  // 「垃圾箱全部删除」「清空垃圾箱」：清掉垃圾箱里的记录，先确认再执行。
  if (
    /(?:垃圾箱|回收站|废纸篓)/.test(text) &&
    !/撤销|恢复/.test(text) &&
    (/清空|清除/.test(text) ||
      /(?:全部|所有|都)?\s*(?:的|里|中)?\s*(?:记录|任务|内容)?\s*(?:删|清|倒|处理)/.test(text))
  )
    return { kind: "trash" };
  // 「今天怎么安排」「明天该怎么安排」都交给安排分支，日期由句中的词决定。
  if (
    (match = text.match(
      /^(今天|今日|明天|后天)(.{0,3})(?:怎么安排|安排|该做什么|做什么|先做什么|计划)$/,
    ))
  )
    return { kind: "arrange", day: resolveDay(match[1] === "今日" ? "今天" : match[1], now) };
  if ((match = text.match(/^安排(?:一下)?(今天|今日|明天|后天|\d{4}-\d{2}-\d{2})?$/)))
    return { kind: "arrange", day: resolveDay(match[1] ?? "今天", now) };
  if (/^(?:怎么安排|该做什么|先做什么)$/.test(text)) return { kind: "arrange" };
  if (/^(你好|hi|帮助|怎么用|ok|嗯)$/i.test(text)) return help(guidance);
  // 「替我备忘一件事」这类没有宾语的说法，交给模型理解后再澄清。
  if (/^(?:替我|帮我|给我)?(?:备忘|记录|记|安排)(?:一下)?(?:一件事|个事|事情|点事)?$/.test(text))
    return { kind: "unknown" };
  // 否定/假设/闲聊仍不写清单；但同类的批量操作（完成A和B、记下X、Y、Z）不再一刀切拦截。
  if (
    /(?:如果|假如|假设|顺便|；|;)|(?<![没不])(?:但|先)?(?:别|不要|不用|暂不|还没|不是要|不想)/.test(
      text,
    )
  )
    return help(
      "我没有修改清单。为避免误操作，请一次说明一个肯定的操作；只想查看时可以说「我有哪些任务？」。",
    );
  // 同一句里既有「完成」又有「删除」这类不同动作，容易误操作，先让用户拆开说。
  if (/(?:完成|做完|做好).*(?:删|移除|去掉)|(?:删|移除|去掉).*(?:完成|做完|做好)/.test(text))
    return help("我看到你在同一句里说了完成和删除两种操作，担心弄错，请分开一条条说。");
  const batchDone = text.match(
    // 「帮我完成」「完成一下」只是口头语，核心还是「完成了X」。
    /^(?:今天|今日|昨天)?\s*(?:我|帮我|给我)?\s*(?:已经|刚刚|刚|已经帮你)?\s*(?:完成了?|做完了?|做好了?|弄完了?|搞定了?|弄好了?)[：:\s]*(?:一下|下)?[：:\s]*(.+)$/,
  );
  // 「已完成吃饭」「帮我完成了吃饭」都直接当成完成，不再交给模型追问。
  const frontDone = text.match(
    /^(?:(?:帮我|给我)?(?:已经|已)?完成(?:了)?(?:一下|下)?[：:\s]*)(.+)$/,
  );
  if (frontDone) {
    const targets = splitTargets(frontDone[1]);
    return targets.length > 1
      ? { kind: "completeMany", targets }
      : { kind: "edit", target: targets[0] ?? frontDone[1], patch: { done: true } };
  }
  // 「给吃饭加备注少放辣」「备注一下广播体操」：把备注写到指定或最近一条任务上。
  // 「我今天要练操，备注一下广播体操」：先记下事情，再把后半句写进同一条任务的备注。
  if (
    (match = text.match(
      /^(.+?)[，,；;]\s*(?:顺便|另外)?(?:帮我|给我)?(?:加个|加|添加)?(?:备注|备忘)(?:一下|下)?(.*)$/,
    ))
  ) {
    const note = match[2].trim().replace(/^(?:一下|下)[：:，,\s]*/, "");
    const parsed = createIntent(match[1].trim(), now);
    if (parsed.kind !== "create") return parsed;
    // 用户已经把话说全（含备注），不必再问一遍，直接记下。
    return {
      kind: "create",
      input: {
        ...parsed.input,
        ...(note ? { remark: note } : {}),
        priority: parsed.input.priority ?? "低",
      },
    };
  }
  if (
    (match = text.match(/^(?:给|把)?(.+?)(?:加|添加|写|记)(?:个|一条|一下)?备注[：:，,\s]*(.*)$/))
  ) {
    // 「帮我把练操加备注…」：去掉开头的口头语，只留任务名。
    const who = match[1].trim().replace(/^(?:帮我|给我|请|麻烦你?)(?:把)?/, "");
    const body = match[2].trim();
    if (!body) return help("要备注什么内容？例如：给交周报加备注带上前端作品。");
    return { kind: "edit", target: who, patch: { remark: body } };
  }
  if ((match = text.match(/^(?:备注|备忘)(?:一下|下)?[：:，,\s]*(.+)$/))) {
    const body = match[1].trim().replace(/^(?:一下|下)[：:，,\s]*/, "");
    if (!body) return help("要备注什么内容？例如：备注一下广播体操。");
    // 不带任务名时，备注写到最近操作过的那一条任务上。
    return { kind: "edit", target: "", patch: { remark: body } };
  }
  if (batchDone) {
    const targets = splitTargets(batchDone[1]);
    if (!targets.length) return help("完成了哪些？例如：完成了吃饭和睡觉。");
    return targets.length > 1
      ? { kind: "completeMany", targets }
      : { kind: "edit", target: targets[0], patch: { done: true } };
  }
  // 「我明天要吃饭、睡觉和跑步」：以「要/需要/想」开头的列举，一次记下多条。
  if (
    (match = text.match(
      /^(?:我)?\s*(大后天|今天|明天|后天|\d{4}-\d{2}-\d{2})?\s*(?:要|需要|得|打算|准备|想)\s*(.+)$/,
    )) &&
    !/优先级|工作量/.test(text) &&
    // 「记下准备演示」「删除准备演示」是明确的单一操作，不能被当成时间列举。
    !/^(?:记下|记一下|帮我记下|帮我记一下|提醒我|添加|新增|删除|删掉|完成)/.test(text) &&
    (() => {
      const parts = splitTargets(match![2]);
      // 只有两个分句且第二个分句带时段（「我晚上想吃饭」）时视为一件事，不走批量。
      if (parts.length !== 2) return parts.length > 1;
      return !/^(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)/.test(parts[1]);
    })()
  ) {
    const day = match[1] ? resolveDay(match[1], now) : undefined;
    const inputs: Fields[] = [];
    for (const part of splitTargets(match[2])) {
      const parsed = createIntent(part, now);
      if (parsed.kind !== "create") return parsed;
      inputs.push({ ...parsed.input, ...(day ? { due: day } : {}) });
    }
    return { kind: "addMany", inputs };
  }
  if (
    /^(?:我有哪些任务|再?给我看看清单|看看我的待办|查看(?:任务|清单|待办)|(?:今天|明天|后天|已完成|未完成|逾期|待办).*(?:哪些|任务|清单)|(?:列出|看看|显示|有哪些).*(?:任务|待办|清单))$/.test(
      text,
    ) ||
    /^(今天|明天|后天)有哪些任务到期$/.test(text)
  ) {
    const token = text.match(datePattern)?.[0];
    return {
      kind: "list",
      day: token ? resolveDay(token, now) : undefined,
      filter: /逾期/.test(text)
        ? "late"
        : /已完成/.test(text)
          ? "done"
          : /待办|未完成/.test(text) || token
            ? "open"
            : undefined,
    };
  }
  if (/^(是否|有没有|能不能|可不可以)/.test(text) || /[吗么？?]$/.test(text)) {
    match = text.match(/^(.+?)(?:已经)?(?:完成了?|买好了?|洗好了?|取好了?)吗$/);
    return match
      ? { kind: "status", target: match[1] }
      : help("你是在询问，我没有更改任务。可以说「查看清单」，或在清单中搜索标题。");
  }
  if ((match = text.match(/^给(.+?)(?:添加|新增|加)(?:一个|一条|个)?子任务[：:\s]*(.+)$/)))
    return { kind: "child", target: match[1], input: { title: match[2] } };
  // 把口语主动词去掉，只留事情本身：「我晚上想吃饭」→「晚上吃饭」。
  const tidy = (part: string) =>
    part
      .replace(
        /^(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)?\s*(?:我)?\s*(?:想要|想|打算|准备|要|需要|得)\s*/,
        "",
      )
      .replace(
        /^(?:我)?\s*(?:想要|想|打算|准备|要|需要|得)\s*(?:在)?\s*(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*/,
        "",
      );
  // 「我晚上想吃饭」：一句话一件事，时段留在备注里，日期、优先级、工作量在确认时一次说清。
  if (
    (match = text.match(
      /^(?:我)?\s*(大后天|明天|后天|今天|凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)?\s*(?:想要|想|打算|准备|计划|要|需要)\s*(?:在)?\s*(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(.+)$/,
    ))
  ) {
    // 「我明天要吃饭」：日期整体交给 due，标题里只留事情本身，不要再把「明天」拆成「天」。
    const stamp = match[1]?.match(/^(?:大后天|明天|后天|今天)$/) ? match[1] : "";
    const period = match[1]?.match(/^(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)$/)
      ? match[1].replace(/^今/, "").replace(/^明/, "")
      : "";
    const body = [stamp, period, tidy(match[2])].filter(Boolean).join(" ");
    if (body && body !== tidy(match[2])) return createIntent(body, now);
  }
  const period = text.match(/(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)/);
  if (period) return createIntent(text.replace(/^记下|^记一下|^提醒我/, "").trim(), now);
  if (
    (match = text.match(
      /^(?:帮我记一下|帮我记下|再记一条|记一下|记下|记录一下|记录|提醒我|添加(?:待办|任务)?|新增(?:待办|任务)?)[：:，,\s]*(.+)$/,
    ))
  ) {
    const body = match[1];
    const parts = body
      .split(
        /[、，,](?!\s*(?:优先级|工作量|[高中低]优先))|以及|还有|和(?=(?:买|喝|跑|抽|洗|取|交|写|读|练|整理))/,
      )
      .map((part) => part.trim());
    if (parts.length === 1) return createIntent(parts[0], now);
    const inputs: Fields[] = [];
    let due: string | null | undefined;
    for (const part of parts) {
      const parsed = createIntent(part, now);
      if (parsed.kind !== "create") return parsed;
      due = parsed.input.due ?? due;
      inputs.push({ ...parsed.input, ...(due ? { due } : {}) });
    }
    return { kind: "addMany", inputs };
  }
  if (/^(?:\d{4}-\d{2}-\d{2}|今天|明天|后天|(?:下周|本周|周)[一二三四五六日])前/.test(text))
    return createIntent(text, now);
  if (/^(今天|明天|后天)(?:凌晨|早上|上午|中午|下午|晚上|\d{1,2}[:：点])/.test(text))
    return createIntent(text, now);
  if (
    (match = text.match(
      /^(?:今天|明天|后天|大后天)?(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(?:我)?\s*(?:想|要|需要|得|打算|准备)\s*(?:去)?\s*(.+)$/,
    )) &&
    /(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)|(?:想|打算|准备)/.test(text) &&
    splitTargets(match[1]).length <= 2
  )
    return createIntent(text, now);
  if ((match = text.match(/^(?:把)?(.*?)(?:改期到|推迟到|改到)(.+)$/))) {
    const token = match[2].match(datePattern)?.[0];
    const due = token === match[2] ? resolveDay(token, now) : undefined;
    return due
      ? { kind: "edit", target: match[1], patch: { due } }
      : help("请告诉我明确的日期，例如「交周报改到下周一」。");
  }
  if (
    (match = text.match(/^(?:把)?(.+?)(?:重命名为|改名为|改名叫)(.+)$/)) ||
    (match = text.match(/^把(.+?)改成(.+?)(?:吧)?$/))
  )
    return { kind: "edit", target: match[1], patch: { title: match[2] } };
  if ((match = text.match(/^(?:把)?(.+?)(?:设为|改为|调为)([高中低])优先级$/)))
    return { kind: "edit", target: match[1], patch: { priority: match[2] as Fields["priority"] } };
  if ((match = text.match(/^(?:重新打开|恢复为待办)\s*(.+)$/)))
    return { kind: "edit", target: match[1], patch: { done: false } };
  if (
    (match =
      text.match(/^(?:删除|移除|删掉)\s*(.+)$/) ??
      text.match(/^(?:把)?(.+?)(?:删掉|删除|移除|删了|去掉|删)(?:掉)?(?:吧|了|啦)?$/))
  ) {
    // 「取快递这句话删掉吧」：先把「这句话/这条任务/这项」这类指代脱掉，再按列举拆分。
    const raw = match[1]
      .replace(/^[，,、\s]+/, "")
      .replace(/(?:这|那)(?:条|个|项|件|句)?(?:任务|待办|事|事情|话)?\s*$/g, "")
      .replace(/[，,、\s]*(?:就|都|也|全部|全)\s*$/g, "")
      .trim();
    const stripped = /^(?:这|那)(?:条|个|项|件|句)?(?:任务|待办|事|事情|话)/.test(raw) || raw !== match[1];
    const targets = splitTargets(raw || match[1]);
    return targets.length > 1
      ? { kind: "deleteMany", targets }
      : // 「取快递这句话删掉吧」已经把话说全了，直接删，不再追问确认。
        { kind: "delete", target: targets[0] ?? match[1], ...(stripped ? { direct: true } : {}) };
  }
  if (
    (match =
      text.match(/^(?:把)?(.+?)(?:标记为|标为)(?:已完成|完成)$/) ??
      text.match(/^完成[：:\s]*(.+)$/) ??
      text.match(/^(.+?)(?:已经|已)?(?:完成了?|做好了|做完了|跑完了)$/))
  )
    return { kind: "edit", target: match[1], patch: { done: true } };
  if ((match = text.match(/^(.+?)(买|洗|取|交)(?:好|完|到)了$/)))
    return { kind: "edit", target: match[2] + match[1], patch: { done: true } };
  if ((match = text.match(/^(买|洗|取|交)(?:好|完|到)了$/)))
    return { kind: "edit", target: match[1], patch: { done: true } };
  if (
    (match = text.match(
      /^(?:我)?(?:刚刚|刚|已经)?(吃|洗|买|读|写|取|交|做|跑)(?:完|好)([^，。？！,!?]+?)(?:了|啦|了啦)$/,
    ))
  )
    return { kind: "edit", target: match[1] + match[2], patch: { done: true } };
  // 「帮我把交周报弄好了」「我把吃饭搞定了」：口语里「把…弄好了」也是完成。
  if (
    (match = text.match(
      /^(?:帮我|给我)?(?:把)?(.+?)(?:已经)?(?:弄|做|搞|办)(?:完|好)(?:了|啦)$/,
    ))
  )
    return { kind: "edit", target: match[1], patch: { done: true } };
  return { kind: "unknown" };
}
