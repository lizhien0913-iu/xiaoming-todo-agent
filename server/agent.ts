import { createHash } from "node:crypto";
import {
  changes,
  dayKey,
  label,
  sayDue,
  type CardAction,
  type Fields,
  type Task,
} from "../shared/tasks.ts";
import { interpret, guidance, datePattern, resolveDay, type Action } from "./intents.ts";
import type { ModelOp, Understanding, TaskBrief, Advice } from "./model.ts";
import {
  Conflict,
  insert,
  modify,
  family,
  reorder,
  trashRemove,
  type TaskStore,
  type Ledger,
} from "./task-store.ts";

type Pending = {
  kind: "choose" | "delete" | "duplicate" | "suggest" | "rename" | "ask" | "clearTrash";
  action: Action;
  snapshot: Task[];
  expires: number;
  phrase?: string;
  roots?: string[];
};
type Session = {
  active?: string;
  pending?: Pending;
  seen: number;
  outcome?: Outcome;
};
// 本地刚给出的回答：交给模型时让它知道自己上一句到底做成了什么，避免它重复或答错。
type Outcome = {
  reply: string;
  done: number;
  op: "create" | "edit" | "delete" | "list";
  text: string;
  // 上一句只是问「这样可以吗」、还没真正执行。
  asked?: boolean;
};
export interface Turn {
  session: string;
  request: string;
  issued: number;
  text: string;
  card?: CardAction;
  history?: { role: "user" | "assistant"; content: string }[];
  // 请求「今天怎么安排」时为 true，由服务端判断是否交给模型。
  arrange?: boolean;
}
const minute = 60_000;
export type ArrangeInput = {
  title: string;
  due: string | null;
  time: string | null;
  priority: string;
  effort: string;
  remark?: string | null;
};
export function sessionChoices(state: Ledger, id: string, now: number): string[] {
  const session = state.sessions[id] as Session | undefined;
  const pending = session?.pending;
  if (!pending || pending.expires < now) return [];
  if (pending.kind === "choose")
    return [...pending.snapshot.map((_, index) => String(index + 1)), "取消"];
  if (pending.kind === "ask") return ["取消"];
  // 只是问「这样可以吗」时也要能点「确认」。
  if (pending.kind === "suggest") return ["确认理解", "取消"];
  if (pending.kind === "clearTrash") return ["确认", "取消"];
  return [
    { rename: "确认改名", delete: "确认删除", duplicate: "仍然新增", suggest: "确认" }[
      pending.kind
    ],
    "取消",
  ];
}
const stamp = (value: unknown) => JSON.stringify(value);
const normalized = (text: string) => text.toLowerCase().replace(/[\s「」“”]/g, "");
const priorityRank: Record<string, number> = { 高: 0, 中: 1, 低: 2 };
// 「全部任务」「所有事情」这类不指向具体某条任务的说法。
const ALL = /全部|所有|一切|每条|每一条|整个清单|整个列表/;
// 本地准备去删除/完成时涉及的目标，用来判断这条到底在不在清单里。
function guardTargets(action: Action): string[] {
  if (action.kind === "delete" || action.kind === "status") return action.target ? [action.target] : [];
  if (action.kind === "edit")
    return action.patch.done === true && action.target ? [action.target] : [];
  if (action.kind === "deleteMany" || action.kind === "completeMany") return action.targets;
  return [];
}
// 需要区分同名任务时才带上日期，避免用户分不清是哪一条。
function describe(task: Task, today: string) {
  const due = task.due
    ? task.due === today
      ? `今天 ${task.due}`
      : // 今天之前的日期直接说「已逾期」，避免「昨天」在候选里读起来像未来的事。
        task.due < today
        ? `已逾期 ${task.due}`
        : `${sayDue(task.due, today)} ${task.due}`
    : "";
  return `「${task.title}${due ? `（${due}）` : ""}」`;
}
function taskDueText(task: Task, now: number) {
  return task.due ? `（${sayDay(task.due, now)} ${task.due}）` : "";
}
// 把日期说成「周六」这样的人话，而不是 2026-11-30。
function sayDay(due: string | null | undefined, now: number) {
  return sayDue(due ?? undefined, dayKey(new Date(now)));
}
  // 批量新增在确认前展示完整信息：日期、时间或时段备注、优先级、工作量。
function describeOne(input: Fields, now: number) {
  const due = input.due ?? dayKey(new Date(now));
  const when = input.time
    ? input.time
    : input.remark && /^(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)$/.test(input.remark)
      ? input.remark
      : "";
  return [`${sayDay(due, now)}（${due}）`, when, `${input.priority ?? "低"}优先`, `工作量${input.effort ?? "小"}`]
    .filter(Boolean)
    .join(" · ");
}
// 新增任务在确认前展示完整信息：日期、时间或时段备注、优先级、工作量。
function describeCreate(input: Fields, now: number) {
  return `你想记下「${input.title}」，${describeOne(input, now)}`;
}
// 把解析出来的动作总结成一句自然的中文，用于「我理解成……」的确认。
function summarize(action: Action, now: number, tasks: Task[] = []): string {
  // 重名的条目在 targets 里用 id 指代，说给用户听时要换回名字。
  const name = (target: string) => tasks.find((task) => task.id === target)?.title ?? target;
  if (action.kind === "create") return describeCreate(action.input, now);
  if (action.kind === "addMany")
    return `你想记下这几件事：${action.inputs
      .map((input) => `「${input.title}」，${describeOne(input, now)}`)
      .join("；")}`;
  if (action.kind === "child")
    return `给「${action.target}」加子任务${describeCreate({ ...action.input, parentId: undefined } as Fields, now)}`;
  if (action.kind === "delete") return `删掉「${name(action.target)}」`;
  if (action.kind === "deleteMany")
    return action.targets.length > 4
      ? `删掉这 ${action.targets.length} 项任务`
      : `删掉「${action.targets.map(name).join("」「")}」`;
  if (action.kind === "completeMany")
    return action.targets.length > 4
      ? `把这 ${action.targets.length} 项都标为完成`
      : `把「${action.targets.map(name).join("」「")}」标为完成`;
  if (action.kind === "reorder") return "调整手动排序";
  if (action.kind === "arrange") return "";
  if (action.kind === "trash") return "清空垃圾箱";
  if (action.kind === "edit") {
    // 用户直接说「完成 X」「已完成 X」时不再反问，直接执行。
    if (action.patch.done === true && !action.target) return "";
    if (action.patch.done === true) return `把「${action.target}」标为完成`;
    if (action.patch.done === false) return `把「${action.target}」重新打开`;
    const bits: string[] = [];
    if (action.patch.due) bits.push(`改到${sayDay(action.patch.due, now)}（${action.patch.due}）`);
    if (action.patch.time !== undefined)
      bits.push(action.patch.time ? `时间设为 ${action.patch.time}` : "清空具体时间");
    if (action.patch.priority) bits.push(`优先级改为${action.patch.priority}`);
    if (action.patch.effort) bits.push(`工作量改为${action.patch.effort}`);
    if (action.patch.remark !== undefined) bits.push("更新备注");
    if (action.patch.title) bits.push(`改名叫「${action.patch.title}」`);
    if (bits.length) return `把「${action.target}」${bits.join("、")}`;
  }
  if (action.kind === "batch") {
    const creates = action.steps.filter((step) => step.kind === "create");
    if (creates.length > 1 && creates.length === action.steps.length)
      return summarize({ kind: "addMany", inputs: creates.map((step) => step.input) }, now);
    return action.steps
      .map((step) => summarize(step, now))
      .filter(Boolean)
      .join("，");
  }
  return "";
}
// 同名的多条任务里选最可能是用户所指的一条：未完成优先，其次日期离今天最近。
function pickBest(matches: Task[], now: number) {
  const today = Date.parse(`${dayKey(new Date(now))}T00:00:00`);
  const distance = (task: Task) =>
    task.due ? Math.abs(Date.parse(`${task.due}T00:00:00`) - today) : Number.MAX_SAFE_INTEGER;
  return [...matches].sort(
    (left, right) =>
      Number(left.done) - Number(right.done) ||
      distance(left) - distance(right) ||
      (left.time ?? "99").localeCompare(right.time ?? "99"),
  )[0];
}
// 把模型输出的结构化操作转成本地可执行的 Action。
// index 用于按标题定位（模型偶尔不给 id），同名的取最合适的一条，而不是整个作废。
function opsToAction(index: Map<string, Task[]>, ops: ModelOp[], state: Ledger): Action | undefined {
  const steps: Action[] = [];
  const pick = (op: ModelOp) => {
    if (op.id) {
      const found = state.tasks.find((task) => task.id === op.id);
      if (found) return found;
    }
    const named = op.title ? index.get(normalized(op.title)) : undefined;
    return named?.length ? pickBest(named, Date.now()) : undefined;
  };
  const open = state.tasks.filter((task) => !task.done);
  const matchesAll = (test: (task: Task) => boolean) =>
    open.length > 0 && open.every(test) && state.tasks.filter(test).length === open.length;
  const guarded = (step: Action): boolean =>
    step.kind === "delete"
      ? matchesAll((task) => task.title === step.target)
      : step.kind === "edit" && step.patch.done === true
        ? matchesAll((task) => task.title === step.target)
        : false;
  // 先说「删除/完成」，再让模型自己拆成清单里每一条时，合并成一句批量操作，别把整份清单念一遍。
  if (
    ops.length > 1 &&
    ops.every((op) => op.op === (ops[0].op === "complete" ? "complete" : "delete")) &&
    new Set(ops.map((op) => op.id ?? op.title)).size >= open.length &&
    ops.every((op) => {
      const task = pick(op);
      return !!task && !task.done;
    })
  ) {
    // 重名的条目改用 id 指代，免得按名字删时同一句话对上多条。
    const targets = open.map((task) =>
      open.filter((other) => other.title === task.title).length > 1 ? task.id : task.title,
    );
    return ops[0].op === "complete"
      ? { kind: "completeMany", targets }
      : { kind: "deleteMany", targets };
  }
  for (const op of ops) {
    if (op.op === "add" && op.title) {
      // 时段（早上/晚上…）说在标题里时，和本地规则一样提到备注，标题只留事情本身。
      const period = op.title.match(/^(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)/);
      const input: Record<string, unknown> = {
        title: period ? op.title.slice(period[1].length).trim() || op.title : op.title,
      };
      if (op.due) input.due = op.due;
      if (op.time) input.time = op.time;
      if (op.priority) input.priority = op.priority;
      if (op.effort) input.effort = op.effort;
      // 模型偶尔把日期当成备注（remark「明天」），这种重复信息不要写进备注明细。
      const note = op.remark
        ?.trim()
        .replace(/^备注[：:]?/, "")
        .trim();
      if (note && !/^(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今天|明天|后天|大后天|\d{4}-\d{2}-\d{2})$/.test(note))
        input.remark = note;
      else if (period && !input.time) input.remark = period[1];
      steps.push({ kind: "create", input: input as never });
    } else if (op.op === "complete") {
      const task = pick(op);
      if (task)
        steps.push({ kind: "edit", target: task.title, id: task.id, patch: { done: true } });
      // 没给 id、标题又对不上时，理解为「全部完成」。
      else if (!op.id && op.title)
        steps.push({ kind: "edit", target: op.title, patch: { done: true } });
    } else if (op.op === "delete") {
      const task = pick(op);
      // 模型没给 id、标题也不是清单里某一条时按标题批量删除（「全部任务清单都删除」）。
      if (task) steps.push({ kind: "delete", target: task.title, id: task.id });
      else if (!op.id && op.title) steps.push({ kind: "delete", target: op.title });
    } else if (op.op === "update") {
      const task = pick(op);
      if (!task) continue;
      const patch: Record<string, unknown> = {};
      if (op.newTitle) patch.title = op.newTitle;
      if (op.due !== undefined) patch.due = op.due;
      if (op.time !== undefined) patch.time = op.time;
      if (op.priority) patch.priority = op.priority;
      if (op.effort) patch.effort = op.effort;
      if (op.remark !== undefined) patch.remark = op.remark;
      if (Object.keys(patch).length)
        steps.push({ kind: "edit", target: task.title, id: task.id, patch: patch as never });
    } else if (op.op === "reorder" && Array.isArray(op.ids)) {
      const ids = op.ids.filter((id) => state.tasks.some((task) => task.id === id));
      if (ids.length) steps.push({ kind: "reorder", ids });
    }
  }
  if (!steps.length) return undefined;
  if (steps.length === 1) return steps[0];
  // 一次要删/完成清单里所有未完成任务时，改成批量操作，避免逐条确认。
  const covered = new Set(
    steps
      .filter((step) => step.kind === "delete" || (step.kind === "edit" && step.patch.done === true))
      .map((step) =>
        step.kind === "delete" ? step.target : step.kind === "edit" ? step.target : "",
      ),
  );
  if (
    steps.every(guarded) &&
    open.length > 1 &&
    open.every((task) => covered.has(task.title) || covered.has(task.id))
  )
    return { kind: "deleteMany", targets: open.map((task) => task.title) };
  return { kind: "batch", steps };
}
// 本地规则给出当日安排：只排这一天（或没写日期）的待办，逾期的不再掺进来。
function localArrange(tasks: Task[], today: string) {
  const open = tasks.filter((task) => !task.done && (!task.due || task.due === today));
  return [...open].sort(
    (left, right) =>
      (left.time ?? "99").localeCompare(right.time ?? "99") ||
      priorityRank[left.priority ?? "低"] - priorityRank[right.priority ?? "低"] ||
      (left.order ?? 0) - (right.order ?? 0),
  );
}
function arrangeText(tasks: Task[], today: string, advice?: Advice) {
  const ordered = localArrange(tasks, today);
  // 用户选了明天/后天时，标题跟着日期说，别再说成「今天」。
  const day = sayDay(today, Date.now());
  // 模型给出的是它自己判断过的执行顺序，直接采用；只有模型不可用时才退回本地排序。
  const spot = advice?.spots?.length
    ? advice.spots
    : ordered.slice(0, 5).map((task) => {
        const when = task.time ? `${task.time} 开始` : "今天内";
        return `${when}：${task.title}（约 ${{ 小: "15 分钟", 中: "45 分钟", 大: "2 小时" }[task.effort ?? "小"]}）`;
      });
  // 布局：按建议顺序逐条写入当天清单的 order，看板列表与回复顺序保持一致。
  if (advice?.spots?.length) {
    const pool = [...ordered].sort((left, right) => right.title.length - left.title.length);
    const matched: Task[] = [];
    const ids = advice.spots
      .map((line) => {
        // 长标题优先匹配，避免「交报告」抢走「记下交报告」的位置。
        const index = pool.findIndex((task) => line.includes(task.title));
        if (index < 0) return undefined;
        matched.push(pool[index]);
        return pool.splice(index, 1)[0].id;
      })
      .filter((id): id is string => !!id);
    if (ids.length) {
      const rank = new Map(ids.map((id, index) => [id, index]));
      // 没被安排到的任务（比如别的日期）保持原有先后，排在建议项之后。
      const rest = [...tasks]
        .filter((task) => !rank.has(task.id))
        .sort(
          (left, right) =>
            (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
            (right.priority ? priorityRank[right.priority] : 2) -
              (left.priority ? priorityRank[left.priority] : 2) ||
            (left.order ?? 0) - (right.order ?? 0),
        );
      const restRank = new Map(rest.map((task, index) => [task.id, ids.length + index]));
      tasks.sort(
        (left, right) =>
          (rank.get(left.id) ?? restRank.get(left.id) ?? ids.length) -
          (rank.get(right.id) ?? restRank.get(right.id) ?? ids.length),
      );
      tasks.forEach((task, index) => {
        task.order = index;
      });
    }
  }
  const head = ordered.length
    ? `安排（${day} ${today}）：`
    : `${day}（${today}）没有待办任务，可以先把要紧的事记下来。`;
  const lines = spot.map((line, index) => `${index + 1}. ${line}`);
  const note = advice?.note ? `\n\n${advice.note}` : "";
  return [head, ...lines].join("\n") + note;
}

function operate(
  state: Ledger,
  session: Session,
  action: Action,
  now: number,
  chosen?: Task,
  confirmed = false,
  confirmedByVoice = false,
): string {
  const wait = (kind: Pending["kind"], snapshot: Task[]) => {
    session.pending = {
      kind,
      action,
      snapshot: structuredClone(snapshot),
      expires: now + 10 * minute,
    };
  };
  if (action.kind === "help") {
    if (action.ask) wait("ask", []);
    return action.answer;
  }
  if (action.kind === "batch")
    return action.steps
      .map((step) => operate(state, session, step, now, undefined, true))
      .join("\n");
  if (action.kind === "reorder") {
    const tasks = reorder(state, action.ids);
    return `已调整手动顺序，当前前 ${Math.min(5, tasks.length)} 项：${tasks
      .slice(0, 5)
      .map((task) => `「${task.title}」`)
      .join("、")}。`;
  }
  if (action.kind === "arrange")
    return arrangeText(state.tasks, action.day ?? dayKey(new Date(now)));
  if (action.kind === "addMany")
    return action.inputs
      .map((input) => operate(state, session, { kind: "create", input }, now))
      .join("\n");
  // 清单里重名的任务很多（比如好几条「健身」），批量删除时只列前几条，避免刷屏。
  const preview = (items: Task[]) =>
    items.length > 6
      ? `${items
          .slice(0, 6)
          .map((task) => `「${task.title}」${taskDueText(task, now)}`)
          .join("\n")}\n…等共 ${items.length} 项`
      : items.map((task) => `「${task.title}」${taskDueText(task, now)}`).join("\n");
  if (action.kind === "deleteMany") {
    const all = action.targets.length >= 6;
    const roots: Task[] = [];
    const missing: string[] = [];
    for (const target of action.targets) {
      // 模型会把重名条目改写成 id，这里直接按 id 定位。
      const byId = state.tasks.find((task) => task.id === target);
      if (byId) {
        roots.push(byId);
        continue;
      }
      const token = target.match(datePattern)?.[0];
      const title = normalized(token ? target.replace(token, "").replace(/^的/, "") : target);
      const matches = state.tasks.filter(
        (task) =>
          normalized(task.title) === title &&
          (!token || task.due === resolveDay(token, new Date(now))),
      );
      if (matches.length !== 1) {
        if (all) {
          missing.push(target);
          continue;
        }
        return `「${target}」${matches.length ? "对应多条，请带上具体日期" : "没有找到"}。这批任务都没删，请重新指定。`;
      }
      roots.push(matches[0]);
    }
    const ids = new Set(roots.map((task) => task.id));
    const group = state.tasks.filter(
      (task) => ids.has(task.id) || (!!task.parentId && ids.has(task.parentId)),
    );
    if (!group.length)
      return missing.length
        ? `你说的应该是全部删除：清单里现在有 ${state.tasks.filter((task) => !task.done).length} 项未完成任务，要全删就回复「全部任务都删掉」。`
        : "这些任务已经不在清单里了，没有删除。";
    wait("delete", group);
    session.pending!.roots = [...ids];
    return `确认删除这 ${group.length} 项吗？\n${preview(group)}\n回复「确认删除」或「取消」。`;
  }
  if (action.kind === "trash") {
    // 「垃圾箱全部删除」「清空垃圾箱」：确认后整箱清掉。
    const items = state.trash;
    if (!items.length) return "垃圾箱是空的，没有需要清空的。";
    if (!confirmedByVoice) {
      session.pending = {
        kind: "clearTrash",
        action,
        snapshot: structuredClone(items),
        expires: now + 10 * minute,
      };
      return items.length === 1
        ? `垃圾箱里只有「${items[0].title}」这一项，彻底删掉就无法恢复，确认清空吗？回复「确认」或「取消」。`
        : `垃圾箱里有 ${items.length} 项已删除的记录，彻底删掉就无法恢复，确认清空吗？回复「确认」或「取消」。`;
    }
    const count = items.length;
    state.trash = [];
    return `已清空垃圾箱，${count} 项记录被彻底删除。`;
  }
  if (action.kind === "unknown") return `我还不确定你想做什么，没有改动。${guidance}`;
  if (action.kind === "completeMany") {
    const resolved: Task[] = [];
    const missing: string[] = [];
    for (const target of action.targets) {
      const token = target.match(datePattern)?.[0];
      const title = normalized(token ? target.replace(token, "").replace(/^的/, "") : target);
      const matches = state.tasks.filter(
        (task) =>
          normalized(task.title) === title &&
          (!token || task.due === resolveDay(token, new Date(now))),
      );
      if (!matches.length) {
        missing.push(target);
        continue;
      }
      const open = matches.filter((task) => !task.done);
      // 只有一条还没完成就直接完成它；已完成的绝不重复列入。
      if (!open.length) {
        resolved.push(pickBest(matches, now));
        continue;
      }
      if (open.length > 1 && !token) {
        // 日期近的排前面：今天第 1、明天第 2，再按具体时间。
        const picked = [...open]
          .sort(
            (left, right) =>
              (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
              (left.time ?? "99").localeCompare(right.time ?? "99") ||
              (left.order ?? 0) - (right.order ?? 0),
          )
          .slice(0, 6);
        session.pending = {
          kind: "choose",
          action: { kind: "edit", target: "", patch: { done: true } },
          snapshot: picked,
          expires: now + 10 * minute,
        };
        return `你说的「${action.targets.join("」「")}」有 ${picked.length} 条，请问是哪一条？回复编号或「取消」：\n${picked
          .map((task, index) => `${index + 1}. ${describe(task, dayKey(new Date(now)))}`)
          .join("\n")}`;
      }
      // 用户说的全是清单里不存在的任务，本地的完成/删除理解靠不住，直接说没找到。
      if (missing.length && !resolved.length)
        return missing.length === 1
          ? `清单里没找到「${missing[0]}」，没有修改任何任务。需要我先记一条吗？`
          : `清单里没找到「${missing.join("」「")}」，没有修改任何任务。`;
      // 多条同名时只完成最可能的一条，不再把其余已完成的一起列出来。
      resolved.push(pickBest(open, now));
    }
    const todo = resolved.filter((task) => !task.done);
    if (!todo.length && !missing.length) {
      return `已经是完成状态了，没有重复标记。`;
    }
    for (const task of todo) modify(state, task.id, { done: true }, dayKey(new Date(now)));
    if (todo.length > 4)
      return `已完成 ${todo.length} 项，今天累计 ${completedToday(state, now)} 项。`;
    const done = todo.map((task) => `「${task.title}」`).join("、");
    const lines: string[] = [];
    if (todo.length)
      lines.push(
        `已完成 ${todo.length} 项：${done}。今天已完成 ${completedToday(state, now)} 项。`,
      );
    if (missing.length)
      lines.push(`清单里没找到「${missing.join("」「")}」，可以换个说法或先新增。`);
    return lines.join("\n");
  }
  if (action.kind === "undo") {
    // 从垃圾箱恢复最近删除的一组（同一次删除的条目时间戳一致）。
    const items = [...state.trash].sort((left, right) => right.deletedAt - left.deletedAt);
    if (!items.length) return "垃圾箱是空的，没有可恢复的任务。";
    const latest = items[0].deletedAt;
    const group = items.filter((entry) => entry.deletedAt === latest);
    const ids = new Set(group.map((entry) => entry.id));
    const roots = group.filter((entry) => !entry.parentId || !ids.has(entry.parentId));
    if (
      roots.some(
        (item) =>
          state.tasks.some((live) => live.id === item.id) ||
          (item.parentId &&
            !ids.has(item.parentId) &&
            !state.tasks.some((parent) => parent.id === item.parentId)),
      )
    )
      return "原任务或父任务已发生变化，请到右侧垃圾箱手动恢复。";
    for (const entry of group) {
      const { deletedAt, ...task } = entry;
      void deletedAt;
      state.tasks.push(task);
    }
    state.trash = state.trash.filter((entry) => !ids.has(entry.id));
    return `已从垃圾箱恢复 ${group.length} 项：${group.map((entry) => `「${entry.title}」`).join("、")}。`;
  }
  if (action.kind === "list") {
    const today = dayKey(new Date(now));
    const items = state.tasks.filter(
      (task) =>
        (!action.day || action.day === (action.filter === "done" ? task.completedDay : task.due)) &&
        (!action.filter ||
          (action.filter === "late"
            ? !!task.due && task.due < today && !task.done
            : task.done === (action.filter === "done"))),
    );
    items.sort(
      (left, right) =>
        (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
        (left.time ?? "99").localeCompare(right.time ?? "99"),
    );
    if (!items.length) {
      const when = action.day ?? today;
      const day = `${when === today ? "今天" : sayDue(when, today)}（${when}）`;
      return action.filter === "done"
        ? `${day}没有已完成的任务。`
        : `${day}没有待办任务，可以先把要紧的事记下来。`;
    }
    return items.map((task) => `【${task.done ? "已完成" : "待办"}】${label(task, today)}`).join("\n");
  }
  if (action.kind === "create") {
    // 今天但钟点已经过了：不记过去的时间，直接告诉用户时间已经过了。
    const today = dayKey(new Date(now));
    if ((action.input.due ?? today) === today && action.input.time) {
      const nowDate = new Date(now);
      const nowClock = `${String(nowDate.getHours()).padStart(2, "0")}:${String(
        nowDate.getMinutes(),
      ).padStart(2, "0")}`;
      if (action.input.time < nowClock)
        return `今天 ${action.input.time} 已经过了，没有记下「${action.input.title}」。要改成现在之后的时间，或者直接说个新的时间，我再记。`;
    }
    // 「我晚上想吃饭」这类带时段、又没说优先级的多半是随口一提，先确认一遍再记。
    if (!confirmed && !confirmedByVoice && action.input.remark && !action.input.priority) {
      wait("ask", []);
      return `${describeCreate(action.input, now)}，这样可以吗？回复「确认」我就记下。`;
    }
    const existing = state.tasks.filter(
      (task) =>
        normalized(task.title) === normalized(action.input.title) &&
        task.parentId === action.input.parentId &&
        task.due === (action.input.due ?? dayKey(new Date(now))) &&
        (task.time ?? null) === (action.input.time ?? null) &&
        // 同一天同一时段确实是同一件事才算重复；已完成过的、或这次带了新备注的可以再记一次。
        !task.done &&
        (!action.input.remark || task.remark === action.input.remark),
    );
    if (existing.length)
      return `${describe(existing[0], dayKey(new Date(now)))}已经记过了，没有重复添加。`;
    const item = insert(state, action.input, dayKey(new Date(now)));
    session.active = item.id;
    // 时段已经作为「· 晚上」出现在结果里，就别再重复写一句备注。
    const note =
      item.remark && !/^(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里)$/.test(item.remark)
        ? `备注：${item.remark}。`
        : "";
    return `已记下「${item.title}」，${describeCreate({ ...item, title: item.title }, now)
      .split("，")
      .slice(1)
      .join("，")}。${note}`;
  }
  const token = action.target.match(datePattern)?.[0];
  // 「完成昨天的取快递」：带日期时只在那一类里找，避免命中同名不同日的任务。
  const day = token ? resolveDay(token, new Date(now)) : undefined;
  const scope = day ? state.tasks.filter((item) => item.due === day) : state.tasks;
  const target = normalized(
    (token ? action.target.replace(token, "").replace(/^的/, "") : action.target).replace(
      /(?:这条任务|这条|的)$/,
      "",
    ),
  );
  if (!chosen) {
    // 模型给了真实 id 时直接定位，避免同名多条时误选别的日期。
    const direct =
      "id" in action && action.id ? state.tasks.find((item) => item.id === action.id) : undefined;
    if (direct) chosen = direct;
  }
  if (!chosen) {
    // 同名可能有昨天、今天等多条，选中后再说「完成它」应当指刚才那条。
    // 只说「备注一下 X」这类空目标，明确指最近操作过的那一条。
    const contextual =
      /^(?:它|这项|这条|刚才那条|这个任务)?$/.test(target) ||
      (action.kind === "edit" && !!action.patch.remark && !target);
    let matches = contextual
      ? scope.filter((item) => item.id === session.active)
      : scope.filter((item) => normalized(item.title) === target);
    let approximate = false;
    if (!contextual && !matches.length) {
      approximate = true;
      const core = target.replace(/^(买|洗|取|交)/, "");
      // “买奶”可能是买牛奶或买酸奶。宽松匹配只能展示候选，不能直接写入。
      matches = scope.filter((item) => {
        const title = normalized(item.title);
        return (
          ((/^[买洗取交]$/.test(target) && title.startsWith(target)) || target.length >= 2) &&
          (title.includes(target) ||
            (core.length >= 2 && title.includes(core)) ||
            (title.startsWith(target[0]) && title.endsWith(target.slice(1))))
        );
      });
    }
    if (!matches.length) {
      // 「全部任务清单都删除」这类说法不是某一条任务名，交给模型结合清单判断，别直接回「找不到」。
      const every =
        (action.kind === "delete" || action.kind === "edit" || action.kind === "status") &&
        !contextual &&
        scope.filter((item) => !item.done).length > 0 &&
        ALL.test(target);
      if (every) {
        const targets = scope.filter((item) => !item.done).map((item) => item.title);
        if (!confirmed) {
          wait("delete", scope.filter((item) => !item.done));
          return `清单里现在有 ${targets.length} 项未完成的任务，要全部删除吗？回复「确认删除」或「取消」。`;
        }
        trashRemove(
          state,
          scope.filter((item) => !item.done),
          now,
        );
        delete session.active;
        return `已删除 ${targets.length} 项任务，可在右侧「垃圾箱」恢复。`;
      }
      return contextual
        ? "你指哪一条？请带上任务名称重新告诉我。"
        : // 只说「备注一下 X」时，X 是备注内容，挂到最近一条任务上。
          action.kind === "edit" && action.patch.remark
          ? "刚才没有选中的任务。请说「给交周报加备注…」带上任务名，或先在清单里点一条任务。"
          : `找不到「${action.target}」，没有修改其他任务。`;
    }
    if (matches.length > 1 || (approximate && matches.length)) {
      // 已经是完成状态的条目不必再让人选，除非用户就是想重新打开它。
      const live = matches.filter((task) => !task.done);
      if (action.kind === "edit" && action.patch.done === true && !live.length) {
        chosen = pickBest(matches, now);
        return `${describe(chosen, dayKey(new Date(now)))}已经是完成状态了。`;
      }
      const options = action.kind === "edit" && action.patch.done ? live : matches;
      // 日期近的排前面：今天第 1、明天第 2，再按具体时间。
      const pool = [...(options.length ? options : matches)].sort(
        (left, right) =>
          (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
          (left.time ?? "99").localeCompare(right.time ?? "99") ||
          (left.order ?? 0) - (right.order ?? 0),
      );
      wait("choose", pool);
      return `你说的「${action.target}」有 ${pool.length} 条，请问是哪一条？回复编号或「取消」：\n${pool
        .map(
          (item, index) =>
            `${index + 1}. ${describe(item, dayKey(new Date(now)))} · ${item.done ? "已完成" : "待办"}`,
        )
        .join("\n")}`;
    }
    chosen = matches[0];
  }
  session.active = chosen.id;
  if (action.kind === "child")
    return operate(
      state,
      session,
      { kind: "create", input: { ...action.input, parentId: chosen.id } },
      now,
    );
  if (action.kind === "status")
    return `${describe(chosen, dayKey(new Date(now)))}目前${chosen.done ? "已完成" : "待办"}。`;
  if (action.kind === "edit" && chosen && !chosen.done && action.patch.done === true) {
    // 选定后直接标记完成；夸奖交给前端的烟花，不再口头刷屏。
    modify(state, chosen.id, { done: true }, dayKey(new Date(now)));
    const count = completedToday(state, now);
    delete session.active;
    return `已完成${describe(chosen, dayKey(new Date(now)))}。今天已完成 ${count} 项。`;
  }
  if (action.kind === "delete") {
    const group = family(state, chosen.id);
    // 「取快递这句话删掉吧」这类整句已经明确要删，直接执行，不再多问一遍。
    if (!confirmed && !action.direct) {
      wait("delete", group);
      return `确认删除${describe(chosen, dayKey(new Date(now)))}${group.length > 1 ? `及其 ${group.length - 1} 个子任务` : ""}吗？回复「确认删除」或「取消」。`;
    }
    trashRemove(state, group, now);
    delete session.active;
    return `已删除${describe(chosen, dayKey(new Date(now)))}，可在右侧「垃圾箱」恢复。`;
  }
  if (action.kind !== "edit" || !changes.safeParse(action.patch).success)
    return "修改内容无效，没有更改清单。";
  // 改到「今天 + 已经过去的钟点」同样不允许，提示用户换一个时间。
  const editedDue = action.patch.due ?? chosen.due ?? dayKey(new Date(now));
  const editedTime = action.patch.time ?? chosen.time;
  if (editedDue === dayKey(new Date(now)) && editedTime) {
    const clock = new Date(now);
    const nowClock = `${String(clock.getHours()).padStart(2, "0")}:${String(
      clock.getMinutes(),
    ).padStart(2, "0")}`;
    if (editedTime < nowClock)
      return `今天 ${editedTime} 已经过了，没有改「${chosen.title}」。请换一个现在之后的时间。`;
  }
  if (Object.entries(action.patch).every(([key, value]) => chosen[key as keyof Task] === value))
    // 已经是完成状态的任务，点「完成」只是再确认一次，不应报错挡住卡片操作。
    return chosen.done && action.patch.done === true
      ? `已完成${describe(chosen, dayKey(new Date(now)))}。`
      : `${describe(chosen, dayKey(new Date(now)))}已经是这个状态，没有重复修改。`;
  if (action.patch.title && !confirmed) {
    wait("rename", [chosen]);
    return `把「${chosen.title}」改叫「${action.patch.title}」，其他安排不变，可以吗？`;
  }
  const item = modify(state, chosen.id, action.patch, dayKey(new Date(now)), true)!;
  if (action.patch.done === true)
    return `已完成${describe(item, dayKey(new Date(now)))}。今天已完成 ${completedToday(state, now)} 项。`;
  if (action.patch.done === false) return `已把「${item.title}」重新打开。`;
  const bits = [
    item.due ? `${sayDay(item.due, now)}（${item.due}）` : "",
    item.time ?? "",
    `${item.priority}优先级`,
    `工作量${item.effort}`,
    item.remark ? `备注：${item.remark}` : "",
  ].filter(Boolean);
  return `已更新「${item.title}」：${bits.join(" · ")}。`;
}
function dispatch(
  state: Ledger,
  session: Session,
  turn: Turn,
  now: number,
  action: Action,
  proposal?: string,
) {
  const text = turn.text.trim().replace(/[。！!]$/, "");
  const pending = session.pending;
  delete session.pending;
  const correction = text.match(/^(?:不对|说错了|我的意思是|我是说)[，,：:\s]*(?:是)?(.+)$/);
  if (correction && !turn.card) {
    if (
      !pending ||
      pending.expires < now ||
      pending.kind !== "suggest" ||
      pending.action.kind !== "create"
    )
      return "刚才的提议没有执行。你想新增、修改还是删除哪项任务？";
    const revised = interpret("记一下" + correction[1], new Date(now));
    if (revised.kind !== "create") return "没改清单。请告诉我正确的事项和日期。";
    const input = { ...pending.action.input, ...revised.input };
    session.pending = {
      kind: "suggest",
      action: { kind: "create", input },
      snapshot: [],
      expires: now + 10 * minute,
    };
    return `明白，是要新增${describeCreate(input, now)}。回复「确认理解」就记下，或回复「取消」。`;
  }
  if (turn.card) {
    const card = turn.card;
    if (card.kind === "add")
      return operate(state, session, { kind: "create", input: card.fields }, now);
    if (card.kind === "reorder") {
      const tasks = reorder(state, card.ids);
      return `顺序已更新，现在前 ${Math.min(3, tasks.length)} 项：${tasks
        .slice(0, 3)
        .map((task) => `「${task.title}」`)
        .join("、")}。`;
    }
    const item = state.tasks.find((task) => task.id === card.id);
    if (!item || stamp(item) !== card.snapshot) return "任务已变化，请查看最新清单后重新操作。";
    return operate(
      state,
      session,
      card.kind === "edit"
        ? { kind: "edit", target: item.title, patch: card.changes }
        : { kind: "delete", target: item.title },
      now,
      item,
      true,
    );
  }
  if (/^(取消|算了|不用了|不删了)$/.test(text))
    return pending ? "已取消，没有修改清单。" : "当前没有待确认的操作。";
  if (pending?.kind === "ask" && pending.expires >= now) {
    // 「我晚上想吃饭」问过之后，用户回「确认」就按原样记下。
    if (
      pending.action.kind === "create" &&
      /^(确认|确定|可以|好|好的|记下吧|嗯|对|是的)$/.test(text)
    ) {
      delete session.pending;
      return operate(state, session, pending.action, now, undefined, true, true);
    }
    // 备注内容留空时问了一句，用户接着说的就是备注内容。
    if (pending.action.kind === "edit" && pending.action.patch.remark === "") {
      const item = state.tasks.find((task) => task.id === session.active);
      if (item) {
        delete session.pending;
        return operate(
          state,
          session,
          { kind: "edit", target: item.title, patch: { remark: text } },
          now,
          item,
        );
      }
    }
  }
  // 上一条是追问时，用户接着说话就是在补充说明：丢掉追问，重新理解这句。
  if (pending?.kind === "ask" && pending.expires >= now) delete session.pending;
  // 接着上一句补充备注：「帮我加个备注」「备注一下」后再补一句内容。
  const last = session.active ? state.tasks.find((task) => task.id === session.active) : undefined;
  if (last && /^(?:(?:帮我|给我)?(?:加个|加|写个|写)备注|(?:备注|备忘)(?:一下|下)?)$/.test(text)) {
    session.pending = {
      kind: "ask",
      action: { kind: "edit", target: last.title, patch: { remark: "" } },
      snapshot: [],
      expires: now + 10 * minute,
    };
    return `要给${describe(last, dayKey(new Date(now)))}备注什么？回复内容就行，或说「给交周报加备注…」指定任务。`;
  }
  const selection = /^(?:第)?(\d+|[一二两三四五六七八九十])(?:个|条|项)?$/.exec(text);
  const consent = /^(可以|好|好的|确定|确认|确认改名|确认删除|仍然新增|确认新增|确认理解)$/.test(
    text,
  );
  if (pending?.kind === "choose" && pending.expires >= now) {
    const token = text.match(datePattern)?.[0];
    // 用户不报编号，而是补一句「明天的」时，按日期从候选里挑出唯一一条。
    if (
      token &&
      /^(?:就|选|是)?(?:昨天|前天|今天|明天|后天|大后天|\d{4}-\d{2}-\d{2}|(?:下周|本周|周)[一二三四五六日天])(?:的|那条|的那条)?$/.test(
        text,
      )
    ) {
      const pool = pending.snapshot.filter((task) => task.due === resolveDay(token, new Date(now)));
      if (pool.length !== 1) {
        session.pending = pending;
        return "这个日期没有唯一匹配，请回复候选编号。";
      }
      const current = state.tasks.find((task) => task.id === pool[0].id);
      if (stamp(current) !== stamp(pool[0])) return "候选已变化，请重新指定。";
      return operate(state, session, pending.action, now, current);
    }
  }
  if (selection || consent) {
    if (!pending || pending.expires < now) return "没有有效的待确认操作，请重新说明。";
    if (pending.kind === "rename" && /^(确认改名|确定|确认|可以|好|好的)$/.test(text)) {
      const item = state.tasks.find((task) => task.id === pending.snapshot[0]?.id);
      if (!item || stamp(item) !== stamp(pending.snapshot[0]))
        return "这条任务刚刚变了，我们重新看一下再改吧。";
      return operate(state, session, pending.action, now, item, true);
    }
    if (pending.kind === "suggest" && /^(确认理解|确认|确定|可以|好|好的)$/.test(text)) {
      // 模型反问「要不要清空垃圾箱」时，用户确认就直接清箱；箱子本来就空就别假装清过。
      if (/清空|清除|永久删除|全部删除/.test(pending.action.kind === "help" ? pending.action.answer : "")) {
        delete session.pending;
        if (!state.trash.length) return "垃圾箱是空的，没有需要清空的。";
        state.trash = [];
        return "已清空垃圾箱，这些记录无法再恢复。";
      }
      return operate(state, session, pending.action, now, undefined, true);
    }
    if (pending.kind === "choose" && selection) {
      const index =
        Number(selection[1]) ||
        "一二三四五六七八九十".indexOf(selection[1].replace("两", "二")) + 1;
      // 编号指向提问时展示的候选，不是当前清单的行号；按原 ID 核对后再操作。
      const old = pending.snapshot[index - 1];
      if (!old) {
        session.pending = pending;
        return "编号不在候选范围内，请重新选择。";
      }
      const item = state.tasks.find((task) => task.id === old.id);
      if (!item) return "候选任务已经不在清单里了，请重新指定。";
      return operate(state, session, pending.action, now, item);
    }
    if (pending.kind === "duplicate" && /^(仍然新增|确认新增)$/.test(text))
      return operate(state, session, pending.action, now, undefined, true);
    if (
      pending.kind === "clearTrash" &&
      (/^(确认|确定|清空|好|是的|对|可以)$/.test(text) || action.kind === "trash")
    ) {
      // 用户确认清空垃圾箱：直接清掉整箱，别再走 operate 重新问一遍。
      if (!state.trash.length) return "垃圾箱是空的，没有需要清空的。";
      const count = state.trash.length;
      state.trash = [];
      return `已清空垃圾箱，${count} 项记录被彻底删除。`;
    }
    if (pending.kind === "delete" && /^(确认删除|确认|确定|删掉|删除)$/.test(text)) {
      if (pending.roots) {
        const ids = new Set(pending.roots);
        const group = state.tasks.filter(
          (task) => ids.has(task.id) || (!!task.parentId && ids.has(task.parentId)),
        );
        if (stamp(group) !== stamp(pending.snapshot)) return "任务已变化，这批任务都没删。";
        trashRemove(state, group, now);
        return `已删除 ${group.length} 项，可在右侧「垃圾箱」恢复。`;
      }
      const root = pending.snapshot.find((item) => item.id === session.active);
      if (!root || stamp(family(state, root.id)) !== stamp(pending.snapshot))
        return "任务已变化，本次删除已取消。";
      return operate(state, session, pending.action, now, root, true);
    }
    if (action.kind === "list" && !turn.card && /[吗么？?]$|有没有|有哪些/.test(turn.text))
      return operate(state, session, action, now);
    // 「suggest」只在用户回确认/取消时留在 session 里；其余新指令已在上游丢弃。
    // 走到这里说明是既不像确认也不像新指令的含糊回复，提示用户选一个。
    session.pending = pending;
    return "此回复不符合上一条提示，请按提示选择或回复「取消」。";
  }
  if (proposal) {
    const said = summarize(action, now, state.tasks);
    // 能说清的动作直接给确认按钮；只是「没听懂」时不要再挂确认，让用户换个说法。
    if (said) {
      session.pending = {
        kind: "suggest",
        action,
        snapshot: [],
        phrase: proposal,
        expires: now + 10 * minute,
      };
      return `我理解为你${said.replace(/^你/, "")}，这样可以吗？回复「确认」我就执行。`;
    }
    return action.kind === "help" ? action.answer : "没听懂这件事，能再说得具体一点吗？";
  }
  if (action.kind === "help") return action.answer;
  // 没有待确认操作时，查看清单照常执行，不必回复「没有有效的待确认操作」。
  return operate(state, session, action, now);
}
// 完成反馈只报数，夸奖交给前端的烟花动画。
function completedToday(state: Ledger, now: number) {
  const today = dayKey(new Date(now));
  return state.tasks.filter((task) => task.done && task.completedDay === today).length;
}
export function createAgent(
  store: TaskStore,
  options: {
    clock?: () => number;
    understand?: (
      text: string,
      tasks: TaskBrief[],
      today: string,
      history?: { role: "user" | "assistant"; content: string }[],
    ) => Promise<Understanding>;
    arrange?: (tasks: ArrangeInput[], today: string, now: Date) => Promise<Advice | undefined>;
  } = {},
) {
  return async (turn: Turn) => {
    const now = (options.clock ?? Date.now)();
    const hash = createHash("sha256")
      .update(stamp([turn.text, turn.card]))
      .digest("hex");
    const key = `${turn.session}:${turn.request}`;
    // 客户端没收到回复，不代表操作失败。同一次请求重试时返回原回执，避免再执行一遍。
    const replay = (state: Ledger) => {
      const found = state.receipts.find((entry) => entry.key === key);
      if (found && found.hash !== hash) throw new Conflict("相同请求编号不能用于不同操作。");
      return found?.answer;
    };
    const previous = store.transaction(replay);
    if (previous !== undefined) return previous;
    if (Math.abs(now - turn.issued) > 24 * 60 * minute)
      throw new Conflict("请求已过期，请核对清单后发起新操作。");
    let action = interpret(turn.text, new Date(now));
    let proposal: string | undefined;
    // 模型反问「要不要这样做」时置位，用来登记待确认。
    let askLater = false;
    const waiting = store.transaction((state) => {
      const session = state.sessions[turn.session] as Session | undefined;
      const pending = session?.pending;
      if (!pending) return undefined;
      // 「suggest」只是上一句新增提议的确认。用户直接说了件新事（不是确认/取消）时，
      // 就把它丢掉，让这句话按新指令交给模型理解，而不是回一句「不符合上一条提示」。
      // 注意：这里必须和 dispatch 里认的同意词一致，否则点「确认理解」会把待确认提前删掉。
      if (pending.kind === "suggest") {
        const reply = turn.text.trim();
        const yes =
          /^(可以|好|好的|确定|确认|确认改名|确认删除|仍然新增|确认新增|确认理解)$/.test(reply);
        const no = /^(取消|算了|不用了?|不对|说错了)$/.test(reply);
        // 说「确认理解」或「取消」时保留，交给 dispatch 真正执行/撤销。
        if (yes || no) return pending.expires >= now ? pending.kind : undefined;
        // 其余是新指令：丢掉旧提议，让模型重新理解这句话。
        delete session!.pending;
        return undefined;
      }
      return pending.expires >= now ? pending.kind : undefined;
    });
    const outcome = store.transaction(
      (state) => (state.sessions[turn.session] as Session | undefined)?.outcome,
    );
    if (action.kind === "list" && /大前|前天/.test(turn.text)) action = { kind: "unknown" };
    const wantsArrange =
      turn.arrange ||
      action.kind === "arrange" ||
      /^(?:今天|今日|明天|后天|安排|怎么安排|该做什么|先做什么).{0,6}(?:怎么安排|安排|该做什么|做什么|先做什么|计划)$/.test(
        turn.text.trim(),
      );
    if (wantsArrange && !turn.card) {
      // 今日安排优先用模型给建议；模型不可用时退回本地排序，保证任何时候都有结果。
      let advice: Advice | undefined;
      const arrangeDay =
        action.kind === "arrange" && action.day ? action.day : dayKey(new Date(now));
      if (options.arrange) {
        // 只把当天的待办交给模型，逾期的旧账不参与本次安排。
        const brief = localArrange(store.list(), arrangeDay)
          .slice(0, 16)
          .map((task) => ({
            title: task.title,
            due: task.due ?? null,
            time: task.time ?? null,
            priority: task.priority ?? "低",
            effort: task.effort ?? "小",
            remark: task.remark ?? null,
          }));
        try {
          advice = await options.arrange(brief, arrangeDay, new Date(now));
        } catch {
          advice = undefined;
        }
      }
      return store.transaction((state) => {
        const saved = replay(state);
        if (saved !== undefined) return saved;
        const answer = arrangeText(state.tasks, arrangeDay, advice);
        state.receipts = state.receipts.filter((entry) => entry.at >= now - 24 * 60 * minute);
        state.receipts.push({ key, hash, answer, at: now });
        return answer;
      });
    }
    // 重复的新增不该直接回「已经记过了」：这多半是本地把整句当任务名，先让模型按原意重新理解。
    // 只有和上一句本来就不一样时才算「重复」，同一句重发时照常提示。
    const duplicated =
      outcome?.op === "create" &&
      normalized(outcome.text ?? "") !== normalized(turn.text) &&
      /已经记过|没有重复添加/.test(outcome.reply);
    // 同上：本地新增的结果和模型理解的是两回事时，采用模型的版本。
    // 上一句本地刚按整句新增过（多半是拆错了），这句用它自己的话重判。
    const tangled =
      outcome?.op === "create" &&
      normalized(outcome.text ?? "") === normalized(turn.text) &&
      (action.kind === "create" || action.kind === "addMany") &&
      !/已经记过|没有重复添加/.test(outcome.reply);
    // 一句话里说了好几件事（多个时间段/多个日期），本地规则只会整句当任务名，直接交给模型拆。
    const compound =
      (turn.text.match(/凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚|点|[:：]\d{2}/g)
        ?.length ?? 0) > 1 ||
      (turn.text.match(/今天|明天|后天|大后天|\d{4}-\d{2}-\d{2}/g)?.length ?? 0) > 1;
    // 按标题分组当前清单，模型只给标题时也能精确定位到具体那一条。
    const index = new Map<string, Task[]>();
    for (const task of store.list()) {
      const key = normalized(task.title);
      index.set(key, [...(index.get(key) ?? []), task]);
    }
    if (
      !turn.card &&
      !waiting &&
      options.understand &&
      !/^(可以|好|好的|确认|确定|确认理解|确认新增|仍然新增|没事|不用了?|取消|算了)$/.test(
        turn.text.trim(),
      ) &&
      !/^(不对|说错了|我的意思是|我是说|明天的|后天的)/.test(turn.text) &&
      (duplicated ||
        // 这句话用户本来就想让小明多拆几件事（好几个动作/时间/日期），一律交给模型判断。
        compound ||
        // 上一句只是问「这样可以吗」时，这句是回答（确认或取消），交给本地流程，别再让模型重判。
        (!!outcome?.asked &&
          /^(确认|确定|是|对|好|行|可以|没错|就这样|不用了?|取消|算了)/.test(turn.text.trim())) ||
        // 本地规则把一整句当成了任务名（含逗号、多个动作），也交给模型拆成真正的事。
        (action.kind === "create" &&
          /[，,；;]|和|还有|、/.test(action.input.title)) ||
        action.kind === "unknown" ||
        // 上一句本地刚按整句新增过（多半是拆错了），这句用它自己的话重判。
        tangled ||
        // 说的是垃圾箱里的东西、而清单里对不上时，交给模型判断是清空还是恢复。
        (/垃圾箱|回收站|废纸篓|已经删|删过的/.test(turn.text) &&
          !guardTargets(action).some((target) =>
            store.list().some((task) => normalized(task.title) === normalized(target)),
          )) ||
        // 本地理解偏了（整句被当成任务名、清单里找不到这条）时也交给模型，别硬报「找不到」。
        ((action.kind === "delete" ||
          action.kind === "deleteMany" ||
          action.kind === "completeMany" ||
          action.kind === "edit" ||
          action.kind === "status") &&
          guardTargets(action).some(
            (target) =>
              ALL.test(target) ||
              !store.list().some((task) => normalized(task.title) === normalized(target)),
          )))
    ) {
      try {
        const brief: TaskBrief[] = store.list().map((task) => ({
          id: task.id,
          title: task.title,
          due: task.due ?? null,
          time: task.time ?? null,
          done: task.done,
          priority: task.priority ?? "低",
          effort: task.effort ?? "小",
          remark: task.remark ?? null,
        }));
        const result = await options.understand(
          turn.text,
          brief,
          dayKey(new Date(now)),
          [
            ...(turn.history ?? []),
            // 上一句本地是怎么答的也告诉模型，避免它再重复一遍同样的错误回答。
            ...(outcome
              ? [
                  {
                    role: "assistant" as const,
                    content: `我上一句对用户说：「${outcome.reply.slice(0, 300)}」`,
                  },
                ]
              : []),
            ...(() => {
              // 用户说的是垃圾箱里的东西时，把垃圾箱内容一起交给模型，它才能判断该清空还是恢复。
              const trash = store.transaction((state) => state.trash);
              const live = [...brief.map((task) => task.title), ...trash.map((entry) => entry.title)];
              const knows = live.some((title) => normalized(turn.text).includes(normalized(title)));
              if (!trash.length || !(knows || /垃圾箱|回收站|废纸篓/.test(turn.text))) return [];
              return [
                {
                  role: "assistant" as const,
                  content: `垃圾箱里现在有 ${trash.length} 项已删除的记录：${trash
                    .slice(0, 10)
                    .map((entry) => `「${entry.title}」`)
                    .join("、")}${trash.length > 10 ? "…" : ""}`,
                },
              ];
            })(),
          ],
        );
        const accepted = opsToAction(
          index,
          result.ops,
          store.transaction((state) => state),
        );
        if (process.env.XM_DEBUG)
          console.error("[model]", JSON.stringify(result.ops), "=>", JSON.stringify(accepted));
        // 模型只会在回复里「说」清空垃圾箱，实际一条也没动：一律改成本地确认，避免它谎称已清空。
        const falseClear =
          !accepted &&
          !!result.ask &&
          /垃圾箱|回收站|废纸篓/.test(result.ask) &&
          /(?:已|已经|全部).{0,6}(?:清空|清除|删除)|(?:清空|清除)(?:了|完毕)/.test(result.ask) &&
          store.transaction((state) => state.trash.length) > 0;
        if (accepted) {
          action = accepted;
          proposal = turn.text;
        } else if (falseClear) action = { kind: "trash" };
        else if (duplicated) action = { kind: "help", answer: outcome!.reply };
        else if (result.ask) {
          // 用户指的其实是已完成的那条（模型看不到「已删/已完成」状态时会反问）：把话说明白。
          const targets = guardTargets(action);
          const doneHit = targets.find((target) =>
            store.list().some((task) => task.done && normalized(task.title) === normalized(target)),
          );
          // 模型把「清空垃圾箱」当成一句直接反问：转成本地可确认的清空操作，用户回「确认」才真删。
          if (
            !result.ops.length &&
            /垃圾箱|回收站|废纸篓/.test(result.ask) &&
            /清空|清除|永久删除|全部删除/.test(result.ask) &&
            /确认|确定/.test(result.ask)
          )
            action = { kind: "trash" };
          else if (doneHit)
            action = {
              kind: "help",
              answer:
                action.kind === "delete" || action.kind === "deleteMany"
                  ? `「${doneHit}」已经完成了，如果你想删掉这条记录，说「删除${doneHit}」我就删。`
                  : `「${doneHit}」已经完成了，不用再标记。`,
            };
          else {
            action = { kind: "help", answer: result.ask, ask: true };
            // 模型在问「要不要这样做」时，把这次的说法记成待确认，用户回「确认」还能继续处理。
            askLater = true;
          }
        } else if (!duplicated && !tangled) {
          // 模型也没理解：如果用户说的其实是已完成的那条，就直接说清楚，别再装不知道清单里有什么。
          const targets = guardTargets(action);
          const doneHit = targets.find((target) =>
            store.list().some((task) => task.done && normalized(task.title) === normalized(target)),
          );
          action = {
            kind: "help",
            answer: doneHit
              ? `「${doneHit}」已经完成了，${
                  action.kind === "delete" || action.kind === "deleteMany" ? "要删掉它吗？" : "不用再标记。"
                }如果需要，说「删除${doneHit}」我就删。`
              : "没听懂这件事，能再说得具体一点吗？",
          };
        }
      } catch {
        action = { kind: "help", answer: "模型暂时不可用，本次没有修改。" + guidance };
      }
      // 没听懂、或模型反问要不要这样做时，留一个待确认：用户回「确认」就重新交模型执行，「取消」就放弃。
      if (askLater || (action.kind === "help" && !action.ask && !proposal)) {
        proposal = turn.text;
        store.transaction((state) => {
          const session = (state.sessions[turn.session] ?? { seen: now }) as Session;
          session.pending = {
            kind: "suggest",
            action:
              askLater && action.kind === "help" ? { kind: "help", answer: action.answer } : action,
            snapshot: [],
            phrase: turn.text,
            expires: now + 10 * minute,
          };
          state.sessions[turn.session] = session;
        });
      }
    }
    return store.transaction((state) => {
      const saved = replay(state);
      if (saved !== undefined) return saved;
      for (const [id, value] of Object.entries(state.sessions))
        if ((value as Session).seen < now - 24 * 60 * minute) delete state.sessions[id];
      const session = (state.sessions[turn.session] ?? { seen: now }) as Session;
      session.seen = now;
      let answer: string;
      try {
        const before = state.tasks.length;
        answer = dispatch(state, session, turn, now, action, proposal);
        // 只问一句「这样可以吗」时还没真正执行，不能记成上一句做成了这件事。
        const asked = !!(
          session.pending &&
          session.pending.expires >= now &&
          (action.kind !== "deleteMany" || session.pending.kind !== "delete")
        );
        // 记下这次到底做成了什么，下次交给模型时作为「我上一句做了什么」的上下文。
        const op: Outcome["op"] =
          action.kind === "list"
            ? "list"
            : action.kind === "delete" || action.kind === "deleteMany"
              ? "delete"
              : action.kind === "create" || action.kind === "addMany" || action.kind === "child"
                ? "create"
                : "edit";
        session.outcome = {
          reply: answer,
          done: before - state.tasks.length,
          op,
          text: turn.text,
          asked,
        };
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
        answer = error.message;
      }
      state.sessions[turn.session] = session;
      state.receipts = state.receipts.filter((entry) => entry.at >= now - 24 * 60 * minute);
      state.receipts.push({ key, hash, answer, at: now });
      return answer;
    });
  };
}
