import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../shared/tasks.ts";

async function launch(context: TestContext, file: string) {
  const child = spawn(process.execPath, ["server/index.ts"], {
    env: { ...process.env, PORT: "0", XIAOMING_DATA_FILE: file, DEEPSEEK_API_KEY: "" },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  };
  context.after(stop);
  const [message] = await once(child.stdout, "data", { signal: AbortSignal.timeout(12000) });
  const origin = String(message).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin);
  const list = async (): Promise<Task[]> => {
    const response = await fetch(origin + "/api/tasks");
    assert.equal(response.status, 200);
    return response.json();
  };
  const session = randomUUID();
  const send = async (text: string, extra: Record<string, unknown> = {}) => {
    const response = await fetch(origin + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: text }],
        session,
        request: randomUUID(),
        issued: Date.now(),
        ...extra,
      }),
    });
    return { status: response.status, ...(await response.json()) };
  };
  return { stop, origin, list, session, send };
}

test("真实服务重启后保留任务与重试回执：旧卡片不能覆盖新状态", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-restart-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "tasks.json");
  const first = await launch(context, file);
  const request = randomUUID();
  await first.send("记下准备演示", { request });
  const [card] = await first.list();
  await first.stop();
  const second = await launch(context, file);
  assert.match(
    (await second.send("记下准备演示", { session: first.session, request })).reply,
    /已记下/,
  );
  assert.deepEqual(await second.list(), [card]);
  await second.send("完成准备演示");
  // 卡片带着生效前的快照，任务已变化时必须拒绝，不能让旧卡片覆盖状态。
  assert.match(
    (
      await second.send("改名", {
        card: {
          kind: "edit",
          id: card.id,
          snapshot: JSON.stringify({ ...card, title: "过期快照" }),
          changes: { title: "过时标题" },
        },
      })
    ).reply,
    /已变化/,
  );
  const response = await fetch(second.origin + "/api/info");
  assert.equal((await response.json()).modelEnabled, false);
  await second.send("删除准备演示");
  await second.send("确认删除");
  assert.deepEqual(await second.list(), []);
  await second.send("撤销删除");
  assert.equal((await second.list())[0].done, true);
});
test("存储写入失败：API 返回错误而不是“已记下”，重试仍然安全", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-io-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "tasks.json");
  const app = await launch(context, file);
  await mkdir(file + ".tmp");
  const request = randomUUID();
  const result = await app.send("记下交申请", { request });
  assert.equal(result.status, 500);
  assert.equal(result.reply, undefined);
  assert.deepEqual(await app.list(), []);
  await rm(file + ".tmp", { recursive: true });
  assert.match((await app.send("记下交申请", { request })).reply, /已记下/);
  assert.equal((await app.list()).length, 1);
});
