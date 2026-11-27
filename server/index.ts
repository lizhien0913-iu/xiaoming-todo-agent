import { join } from "node:path";
import { createAgent } from "./agent.ts";
import { advise, understand } from "./model.ts";
import { createApp } from "./app.ts";
import { createJsonTaskStore } from "./task-store.ts";

const tasks = createJsonTaskStore(process.env.XIAOMING_DATA_FILE || join("data", "tasks.json"));
// 聊天和任务 API 共用同一个存储，确保聊天中新增的待办能从清单接口查到。
const app = createApp({
  run: createAgent(tasks, {
    understand: process.env.DEEPSEEK_API_KEY ? understand : undefined,
    arrange: process.env.DEEPSEEK_API_KEY ? advise : undefined,
  }),
  modelEnabled: !!process.env.DEEPSEEK_API_KEY,
  tasks,
});
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object")
    console.log(`小明智能体已启动：http://127.0.0.1:${address.port}`);
});
