import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgent, type Turn } from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";
import { dayKey } from "../shared/tasks.ts";
import { resolveDay } from "./intents.ts";

function fixture(
  context: TestContext,
  understand?: (
    text: string,
    tasks: { id: string; title: string; due: string | null; done: boolean }[],
    today: string,
  ) => Promise<{ ops: unknown[]; ask?: string }>,
) {
  const dir = mkdtempSync(join(tmpdir(), "xiaoming-agent-"));
  context.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "tasks.json"),
    store = createJsonTaskStore(file),
    session = randomUUID();
  let now = new Date(2026, 10, 26, 10).getTime();
  const run = createAgent(store, { clock: () => now, understand: understand as never });
  const send = (text: string, extra: Partial<Turn> = {}) =>
    run({ text, request: randomUUID(), session, issued: now, ...extra });
  return {
    file,
    store,
    send,
    session,
    advance: (delta: number) => {
      now += delta;
    },
  };
}
test("官方对话：状态隔离、确认后删除，重新打开存储后结果不变", async (context) => {
  const { store, file, send } = fixture(context);
  await send("帮我记一下买牛奶");
  await send("再记一条取快递");
  assert.match(await send("我有哪些任务？"), /【待办】取快递[^\n]*\n【待办】买牛奶/);
  await send("牛奶买好了");
  assert.deepEqual(
    store
      .list()
      .map((task) => [task.title, task.done])
      .sort(),
    [
      ["买牛奶", true],
      ["取快递", false],
    ],
  );
  assert.match(await send("取快递这条删掉吧"), /已删除/);
  assert.equal(store.list().length, 1);
  assert.match(await send("再给我看看清单"), /^【已完成】买牛奶/m);
  assert.deepEqual(createJsonTaskStore(file).list(), store.list());
});
test("不存在、询问和否定不能修改其他任务", async (context) => {
  const { store, send } = fixture(context);
  await send("帮我记一下买牛奶");
  const before = store.list();
  for (const phrase of [
    "豆浆买好了",
    "牛奶还没买",
    "牛奶买好了吗？",
    "不要删除买牛奶",
    "帮我记一下",
  ]) {
    await send(phrase);
    assert.deepEqual(store.list(), before);
  }
});
test("候选绑定原 ID 而不是清单索引；过期候选不可用", async (context) => {
  const { store, send, advance } = fixture(context);
  store.create("取自己的快递");
  store.create("帮妈妈取快递");
  // 新任务排最前，清单顺序是：帮妈妈取快递、取自己的快递。
  assert.match(await send("完成快递"), /哪一条/);
  store.create("第三个快递");
  assert.equal(store.list().find((task) => task.title === "帮妈妈取快递")?.done, false);
  await send("1");
  assert.equal(store.list().find((task) => task.title === "帮妈妈取快递")?.done, true);
  assert.equal(store.list().find((task) => task.title === "取自己的快递")?.done, false);
  await send("删除快递");
  advance(11 * 60000);
  assert.match(await send("第一个"), /没有有效/);
  assert.equal(store.list().length, 3);
});
test("同日期重复添加或重放都不会新增", async (context) => {
  const { store, send } = fixture(context);
  const request = randomUUID();
  const original = await send("记下洗衣服", { request });
  assert.equal(await send("记下洗衣服", { request }), original);
  await assert.rejects(send("记下其他", { request }));
  assert.match(await send("记下洗衣服"), /没有重复添加/);
  await send("取消");
  assert.equal(store.list().length, 1);
  await send("记下洗衣服");
  await send("仍然新增");
  assert.equal(store.list().length, 1);
});
test("跨日期同名，口语完成后可以直接回答哪天", async (context) => {
  const { send, store } = fixture(context);
  await send("记一下明天买牛奶");
  await send("记一下后天买牛奶");
  assert.match(await send("买好了"), /哪一条/);
  await send("明天的");
  assert.deepEqual(
    store
      .list()
      .map((task) => [task.due, task.done])
      .sort(),
    [
      ["2026-11-27", true],
      ["2026-11-28", false],
    ],
  );
});
test("批量事项继承日期，过去日期整批拒绝，删除可撤销", async (context) => {
  const { send, store } = fixture(context);
  await send("记一下我明天跑步，买烟，喝酒");
  // 新任务排在最前，批量新增时后一项在前，所以这里按标题取回日期。
  assert.deepEqual(
    store.list().map((item) => [item.title, item.due]),
    ["喝酒", "买烟", "跑步"].map((title) => [title, "2026-11-27"]),
  );
  await send("跑步完成");
  assert.ok(store.list().find((item) => item.title === "跑步")?.done);
  assert.match(await send("记一下我昨天要跑步"), /已经过去/);
  await send("记一下明天要跑步");
  // 已完成的那条不占位，可以直接再记一次同名任务。
  assert.equal(store.list().length, 4);
  assert.match(await send("记一下明天要跑步，备注穿新鞋"), /已记下.*备注：穿新鞋/);
  assert.equal(store.list().length, 5);
  assert.match(await send("记一下明天要跑步"), /已经有这个任务|没有重复/);
  await send("删除跑步和抽烟");
  assert.equal(store.list().length, 5);
  await send("记一下抽烟");
  assert.match(await send("删除抽烟"), /确认删除/);
  await send("确认删除");
  // 跑步有三条（一条已完成、两条待办，其中一条带备注），带日期的删除也先让用户选。
  assert.match(await send("删除明天的跑步"), /有 3 条/);
  assert.match(await send("1"), /确认删除/);
  assert.match(await send("确认删除"), /已删除/);
  assert.deepEqual(
    store
      .list()
      .map((item) => item.title)
      .sort(),
    ["买烟", "喝酒", "跑步", "跑步"].sort(),
  );
  await send("撤销删除");
  assert.ok(["抽烟", "跑步"].every((title) => store.list().some((item) => item.title === title)));
});
test("用户纠正新增提议后确认才执行，不再次调用模型", async (context) => {
  let calls = 0;
  const { send, store } = fixture(context, async () => {
    calls++;
    return { ops: [{ op: "add", title: "简历发给老师", due: "2026-11-27" }] };
  });
  assert.match(await send("替我备忘一件事"), /这样可以吗/);
  assert.equal(store.list().length, 0);
  await send("确认");
  assert.equal(calls, 1);
  assert.equal(store.list()[0].title, "简历发给老师");
  assert.equal(store.list()[0].due, "2026-11-27");
});
test("确认严格绑定会话和任务快照，改名使旧确认失效", async (context) => {
  const { store, send } = fixture(context);
  const task = store.create("取快递");
  await send("删除取快递");
  await send("确认删除", { session: randomUUID() });
  assert.equal(store.list().length, 1);
  store.update(task.id, { title: "取文件" });
  assert.match(await send("确认删除"), /已变化/);
  assert.equal(store.list().length, 1);
});
test("截止日、改期、改名、优先级和工作量", async (context) => {
  const { store, send } = fixture(context);
  await send("周五前把实习申请交了，优先级高，工作量大");
  const task = store.list()[0];
  assert.equal(task.due, "2026-11-27");
  assert.equal(task.priority, "高");
  assert.equal(task.effort, "大");
  assert.match(await send("明天有哪些任务到期？"), /实习申请/);
  await send("改到下周一");
  assert.equal(store.list()[0].due, "2026-11-30");
  await send(`${task.title}改名为交申请`);
  await send("确认改名");
  assert.equal(store.list()[0].title, "交申请");
  assert.match(await send("帮我记一下2027-02-30开会"), /日期不存在/);
  assert.equal(store.list().length, 1);
  assert.equal(resolveDay("明天", new Date(2026, 11, 31)), "2027-01-01");
  assert.equal(dayKey(new Date(2028, 1, 29)), "2028-02-29");
});
test("父子任务约束、整组删除与撤销", async (context) => {
  const { store, send } = fixture(context);
  await send("记下准备面试");
  await send("给准备面试加子任务复习项目");
  assert.equal(store.list()[0].parentId, store.list()[1].id);
  assert.match(await send("完成准备面试"), /子任务/);
  await send("完成复习项目");
  await send("完成准备面试");
  assert.match(await send("删除准备面试"), /1 个子任务/);
  await send("确认删除");
  assert.equal(store.list().length, 0);
  await send("撤销删除");
  assert.equal(store.list().length, 2);
  assert.ok(store.list().every((task) => task.done));
});
test("过期卡片编辑被拒绝，重新打开不影响其他任务", async (context) => {
  const { store, send } = fixture(context);
  const task = store.create("交报告");
  store.update(task.id, { done: true });
  assert.match(
    await send("编辑", {
      card: {
        kind: "edit",
        id: task.id,
        snapshot: JSON.stringify(task),
        changes: { title: "旧改动" },
      },
    }),
    /已变化/,
  );
  await send("重新打开交报告");
  assert.deepEqual(store.list(), [task]);
});
test("模型只建议，不执行；异常不伪造成功", async (context) => {
  const first = fixture(context, async () => ({ ops: [{ op: "delete", title: "取快递" }] }));
  first.store.create("取快递");
  assert.match(await first.send("麻烦把快递那件事从清单拿走"), /这样可以吗/);
  assert.equal(first.store.list().length, 1);
  await first.send("确认");
  assert.equal(first.store.list().length, 0);
  const second = fixture(context, async () => {
    throw Error("offline");
  });
  assert.match(await second.send("随手帮个忙"), /暂时不可用/);
  assert.equal(second.store.list().length, 0);
});
test("损坏的存储保留原样，不当成空清单", async (context) => {
  const { file, send } = fixture(context);
  writeFileSync(file, "not-json");
  await assert.rejects(send("记下不要丢数据"));
  assert.equal(readFileSync(file, "utf8"), "not-json");
});
