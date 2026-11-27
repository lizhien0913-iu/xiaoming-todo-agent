import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatHistory } from "./ChatHistory.tsx";
import { Board } from "./Board.tsx";
import {
  clearTrash,
  readBoard,
  reorderTasks,
  requestReply,
  restoreTrash,
  purgeTrash,
  type Outgoing,
} from "./chat-client.ts";
import type { ChatMessage } from "../shared/chat.ts";
import { shiftDay, type CardAction, type Task, type TrashEntry } from "../shared/tasks.ts";

type Memory = { session: string; messages: ChatMessage[]; outbox?: Outgoing; choices?: string[] };
const storage = "xiaoming.desk.v2";
const fresh = () => crypto.randomUUID();
function load(): Memory {
  try {
    const data = JSON.parse(sessionStorage.getItem(storage) ?? "null");
    if (data?.session && Array.isArray(data.messages)) return data;
  } catch {
    /* 隐私模式下仍可在当前页面使用。 */
  }
  return { session: fresh(), messages: [] };
}
type Reminder = {
  key: string;
  id: string;
  title: string;
  due: string;
  time: string;
  // 距离开始还有多少分钟，用来把「1 小时后开始」说成真实剩余时间。
  left: number;
};
// 把剩余分钟说成人话：55 分钟 / 25 分钟 / 马上开始。
function sayLeft(left: number) {
  if (left <= 0) return "现在开始";
  if (left < 5) return "不到 5 分钟后开始";
  return `${left} 分钟后开始`;
}

// 提醒：只在有具体日期和钟点的任务开始前 1 小时提示。
function dueReminders(tasks: Task[], now: Date): Reminder[] {
  const day = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
  const minutes = now.getHours() * 60 + now.getMinutes();
  const list: Reminder[] = [];
  for (const task of tasks) {
    if (task.done || task.due !== day || !task.time) continue;
    const [hour, minute] = task.time.split(":").map(Number);
    const start = hour * 60 + minute;
    // 到点前 1 小时到下点之间提示一次。
    if (minutes >= start - 60 && minutes < start)
      list.push({
        key: `${task.id}:soon:${task.time}`,
        id: task.id,
        title: task.title,
        due: day,
        time: task.time,
        left: start - minutes,
      });
  }
  return list;
}
export default function App() {
  const [memory, setMemory] = useState<Memory>(load),
    [draft, setDraft] = useState(""),
    [busy, setBusy] = useState(false),
    [problem, setProblem] = useState(""),
    [boardError, setBoardError] = useState(""),
    [celebrated, setCelebrated] = useState<string | undefined>(),
    [party, setParty] = useState(0),
    [quickDay, setQuickDay] = useState("today"),
    [panel, setPanel] = useState(false);
  const [items, setItems] = useState<Task[]>([]),
    [trash, setTrash] = useState<TrashEntry[]>([]),
    [today, setToday] = useState(""),
    [model, setModel] = useState(false),
    [ready, setReady] = useState(false);
  const lock = useRef(false),
    version = useRef(0),
    timer = useRef<number>(0),
    input = useRef<HTMLTextAreaElement>(null),
    sent = useRef<Set<string>>(new Set());
  const [clock, setClock] = useState(() => new Date()),
    [shown, setShown] = useState<string[]>([]),
    [notified, setNotified] = useState(false);
  useEffect(() => {
    const tick = window.setInterval(() => setClock(new Date()), 30000);
    return () => window.clearInterval(tick);
  }, []);
  const reminders = useMemo(() => dueReminders(items, clock), [items, clock]);
  useEffect(() => {
    const fresh = reminders.filter((item) => !sent.current.has(item.key));
    if (!fresh.length) return;
    for (const item of fresh) sent.current.add(item.key);
    setShown((keys) => [...new Set([...keys, ...fresh.map((item) => item.key)])]);
    if (typeof Notification !== "undefined" && Notification.permission === "granted")
      for (const item of fresh)
        new Notification(`小明提醒：${item.time} 的任务${sayLeft(item.left)}`, {
          body: item.title,
          icon: "/logo.png",
        });
  }, [reminders]);
  function askNotify() {
    if (typeof Notification === "undefined") return;
    void Notification.requestPermission().then((state) => setNotified(state === "granted"));
  }
  useEffect(() => {
    setNotified(typeof Notification !== "undefined" && Notification.permission === "granted");
  }, []);
  function persist(value: Memory) {
    try {
      sessionStorage.setItem(storage, JSON.stringify(value));
    } catch {
      /* 本地存储不可用不应阻断已确认的服务器响应。 */
    }
    setMemory(value);
  }
  const refresh = useCallback(async () => {
    // 多次刷新可能乱序返回，只采用最近一次的结果，避免旧清单盖住刚完成的操作。
    const sequence = ++version.current;
    try {
      const board = await readBoard();
      if (sequence !== version.current) return;
      setItems(board.items);
      setTrash(board.trash);
      setToday(board.today);
      setModel(board.modelEnabled);
      setReady(true);
      setBoardError("");
    } catch {
      if (sequence === version.current)
        setBoardError("清单未同步，请刷新后再操作。已有视图可能不是最新。");
    }
  }, []);
  useEffect(() => {
    void refresh();
    const foreground = () => void refresh();
    window.addEventListener("focus", foreground);
    return () => window.removeEventListener("focus", foreground);
  }, [refresh]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function send(text: string, card?: CardAction, retry = false, control = !!card) {
    if (lock.current || (!retry && memory.outbox) || !text.trim()) return;
    lock.current = true;
    setBusy(true);
    setProblem("");
    const history = memory.messages.slice(-10);
    // 依据本轮之前的任务状态，判断这次请求是不是把任务标记为完成（用于放烟花）。
    const doneBefore = new Map(items.map((item) => [item.id, item.done]));
    const turn: Outgoing =
      retry && memory.outbox
        ? memory.outbox
        : {
            session: memory.session,
            request: fresh(),
            issued: Date.now(),
            text: text.trim(),
            card,
            control,
            messages: control
              ? undefined
              : [...history, { role: "user" as const, content: text.trim() }],
          };
    // 先保留原请求及其编号；即使回复丢失，重试仍能复用服务端的同一份回执。
    persist({ ...memory, outbox: turn });
    try {
      const answer = await requestReply(turn);
      const next = await readBoard().catch(() => undefined);
      const replyMessage = { role: "assistant" as const, content: answer.reply };
      persist({
        session: memory.session,
        choices: answer.choices,
        messages: turn.control
          ? [...memory.messages, replyMessage].slice(-80)
          : [...memory.messages, { role: "user" as const, content: turn.text }, replyMessage].slice(
              -80,
            ),
      });
      if (!turn.control) setDraft("");
      // 完成任务后的反馈：清单里的任务弹一次“打卡”动画，页面上放一小把烟花。
      const finished =
        card?.kind === "edit" && card.changes.done === true
          ? card.id
          : next?.items.find((item) => !doneBefore.get(item.id) && item.done)?.id;
      if (finished) {
        setCelebrated(finished);
        setParty((value) => value + 1);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCelebrated(undefined), 2200);
      }
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法连接。");
      if (!turn.control) setDraft(turn.text);
    } finally {
      await refresh();
      setBusy(false);
      lock.current = false;
    }
  }
  const choices = memory.choices ?? [];
  const open = items.filter((item) => !item.done),
    blocked = busy || !!memory.outbox;
  // 逾期口径和清单一致：日期已过，或就是今天但钟点已经过了。
  const latePassed = (item: Task) => {
    if (!item.due || item.due > today) return false;
    if (item.due < today) return true;
    const now = new Date();
    const nowClock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    return !!item.time && item.time < nowClock;
  };
  const late = open.filter(latePassed).length,
    dueToday = open.filter((item) => item.due === today),
    doneToday = items.filter((item) => item.done && item.completedDay === today).length,
    allToday = dueToday.length + doneToday,
    progress = allToday ? Math.round((doneToday / allToday) * 100) : 0;
  // 今日重点只看今天的事：逾期的不掺进来，最多列三条。
  const focus = [...dueToday]
    .sort(
      (left, right) =>
        (left.time ?? "99").localeCompare(right.time ?? "99") ||
        ({ 高: 0, 中: 1, 低: 2 } as Record<string, number>)[left.priority ?? "低"] -
          ({ 高: 0, 中: 1, 低: 2 } as Record<string, number>)[right.priority ?? "低"],
    )
    .slice(0, 3);
  const activeShown = shown.filter((key) => reminders.some((item) => item.key === key));
  // 快捷栏日期：只有「具体日期」和默认的今天两种，指令里固定带上日期。
  const quickDate =
    !today || quickDay === "today"
      ? ""
      : /^\d{4}-\d{2}-\d{2}$/.test(quickDay)
        ? quickDay
        : shiftDay(today, Number(quickDay));
  // 按钮和日期提示：今天写字，其他日期直接写完整日期，不要「明天」这类相对说法。
  const quickLabel = quickDate && quickDate !== today ? quickDate : "今天";
  // 快捷指令：日期用「绝对日期 + 今天/明天」一起说，保证识别和本地展示一致。
  const quickPhrase = (kind: string) => `${quickDate || "今天"}的${kind}`;
  const quickCall = (kind: "清单" | "待办" | "已完成" | "安排") =>
    kind === "安排" ? `安排${quickDate || "今天"}` : `查看${quickPhrase(kind)}`;
  return (
    <div className="desk">
      {!!party && (
        <div key={party} className="fireworks" aria-hidden="true">
          {Array.from({ length: 18 }, (_, index) => (
            <i
              key={index}
              style={{ "--angle": `${index * 20}deg`, "--hue": `${20 + index * 14}` } as never}
            />
          ))}
        </div>
      )}
      <header>
        <div className="brand">
          <img src="/logo.png" alt="" />
          <b>TokeNow</b>
          <i />
          个人工作台
        </div>
        <span className="mode">
          <em />
          {model ? "模型辅助已启用" : "本地模式"}
        </span>
        <button
          className={`focus-toggle${focus.length || activeShown.length ? " has" : ""}`}
          aria-expanded={panel}
          onClick={() => setPanel((open) => !open)}
        >
          今日重点
          {ready && !!allToday && <small>{doneToday}/{allToday}</small>}
          {!!activeShown.length && <i>{activeShown.length}</i>}
        </button>
      </header>
      <main>
        <div className="intro">
          <div>
            <span className="eyebrow">PERSONAL WORKSPACE</span>
            <h1>小明待办</h1>
            <p>说出要做的事，把注意力留给行动。</p>
          </div>
          <div className="metrics" aria-label="今日概览">
            <div className="metric">
              <b>{ready ? open.length : "—"}</b>
              <small>待处理</small>
            </div>
            <div className="metric">
              <b>{ready ? dueToday.length : "—"}</b>
              <small>今天到期</small>
            </div>
            <div className={`metric ${late ? "warn" : ""}`}>
              <b>{ready ? late : "—"}</b>
              <small>已逾期</small>
            </div>
            <div className="metric done">
              <b>{ready ? doneToday : "—"}</b>
              <small>今日已完成</small>
              {allToday > 0 && (
                <span className="progress" aria-hidden="true">
                  <i style={{ width: `${progress}%` }} />
                </span>
              )}
            </div>
          </div>
        </div>
        {boardError && (
          <div role="alert" className="alert">
            {boardError} <button onClick={refresh}>重新读取</button>
          </div>
        )}
        {typeof Notification !== "undefined" && !notified && (
          <div className="reminders">
            <div className="reminder">
              <strong>提醒通知</strong>
              <small>允许后，有具体时间的任务会在开始前 1 小时提醒你（临近才记的任务按实际剩余时间提醒）</small>
              <button onClick={askNotify}>开启</button>
            </div>
          </div>
        )}
        <div className="workspace">
          <section className="panel chat">
            <div className="panehead">
              <div>
                <span className="eyebrow">ASSISTANT</span>
                <h2>和小明聊聊</h2>
              </div>
              <div className="choices">
                <button
                  disabled={blocked || !memory.messages.length}
                  onClick={() => {
                    if (window.confirm("清空本页聊天记录并开始新对话？任务清单不会改变。")) {
                      persist({ session: fresh(), messages: [] });
                    }
                  }}
                >
                  清空对话
                </button>
              </div>
            </div>
            <ChatHistory
              messages={memory.messages}
              pending={busy && !memory.outbox?.control}
              onSelectPrompt={(text) => {
                setDraft(text);
                input.current?.focus();
              }}
              onRemove={(index) =>
                persist({ ...memory, messages: memory.messages.filter((_, at) => at !== index) })
              }
            />
            <div className="compose">
              <div className="quickbar" aria-label="快捷指令">
                <input
                  type="date"
                  className="quickdate"
                  aria-label="选择日期"
                  value={quickDate || today}
                  disabled={!ready || blocked || !today}
                  onChange={(event) => setQuickDay(event.target.value || "today")}
                />
                {quickLabel !== "今天" && <span className="quickday">{quickLabel}</span>}
                <button
                  className="choice-primary"
                  disabled={!ready || blocked}
                  onClick={() => void send(quickCall("安排"))}
                >
                  安排{quickLabel}
                </button>
                {(["清单", "待办", "已完成"] as const).map((kind) => (
                  <button
                    key={kind}
                    className="choice-secondary"
                    disabled={!ready || blocked}
                    onClick={() => void send(quickCall(kind))}
                  >
                    查{kind}
                  </button>
                ))}
              </div>
              {!!choices.length && !blocked && (
                <div className="choices">
                  {choices.map((choice, index) => (
                    <button
                      key={choice}
                      className={index === 0 ? "choice-primary" : "choice-secondary"}
                      onClick={() => void send(choice, undefined, false, true)}
                    >
                      {choice}
                    </button>
                  ))}
                </div>
              )}
              {memory.outbox && !busy && (
                <div role="alert" className="alert">
                  {problem || "上次请求未收到回执。"} 请先核对清单，可用原请求重试。
                  <div>
                    <button onClick={() => void send(memory.outbox!.text, undefined, true)}>
                      安全重试
                    </button>{" "}
                    <button
                      onClick={() => {
                        if (!memory.outbox!.control) setDraft(memory.outbox!.text);
                        persist({ session: memory.session, messages: memory.messages });
                        setProblem("");
                      }}
                    >
                      已核对，结束重试
                    </button>
                  </div>
                </div>
              )}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void send(draft);
                }}
              >
                <textarea
                  ref={input}
                  aria-label="消息"
                  rows={2}
                  maxLength={1000}
                  value={draft}
                  readOnly={blocked}
                  placeholder="例如：帮我记一下明天交周报，优先级高"
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void send(draft);
                    }
                  }}
                />
                <button className="send" aria-label="发送消息" disabled={blocked || !draft.trim()}>
                  ↑
                </button>
              </form>
              <small>
                {model ? "复杂表达可能将本轮文字发送到 DeepSeek" : "本地解析 · 不发送至模型"}
                　/　Enter 发送
              </small>
            </div>
          </section>
          <Board
            items={items}
            trash={trash}
            today={today}
            busy={blocked || !ready || !!boardError}
            celebrated={celebrated}
            onAction={(text, card) => void send(text, card)}
            onRefresh={refresh}
            onMove={async (ids) => {
              try {
                await reorderTasks(ids);
              } catch (cause) {
                window.alert(cause instanceof Error ? cause.message : "排序失败。");
              }
              await refresh();
            }}
            onRestore={async (id) => {
              try {
                await restoreTrash(id);
              } catch (cause) {
                window.alert(cause instanceof Error ? cause.message : "恢复失败。");
              }
              await refresh();
            }}
            onPurge={async (id) => {
              try {
                await purgeTrash(id);
              } catch (cause) {
                window.alert(cause instanceof Error ? cause.message : "彻底删除失败。");
              }
              await refresh();
            }}
            onClearTrash={async () => {
              try {
                await clearTrash();
              } catch (cause) {
                window.alert(cause instanceof Error ? cause.message : "清空垃圾箱失败。");
              }
              await refresh();
            }}
          />
        </div>
      </main>
      {panel && (
        <aside className="sidepanel" aria-label="今日重点与提醒">
          <div className="sidehead">
            <b>今日重点</b>
            <button className="sideclose" aria-label="收起" onClick={() => setPanel(false)}>
              ×
            </button>
          </div>
          <small className="sidedate">TODAY · {today || "—"}</small>
          <strong className="sidetotal">
            {ready
              ? allToday
                ? `今天共 ${allToday} 项，已完成 ${doneToday} 项`
                : "今天还没有安排，先把要紧的事记下来"
              : "正在读取今天的安排…"}
          </strong>
          <ol>
            {focus.map((item) => (
              <li key={item.id}>
                <span className={`prio ${item.priority ?? "低"}`}>{item.priority ?? "低"}</span>
                <span className="focus-title">{item.title}</span>
                <small>
                  {item.time ? item.time : "今天内"} · 工作量{item.effort ?? "小"}
                </small>
              </li>
            ))}
            {ready && !focus.length && (
              <li className="muted">
                {allToday ? "今天的任务都完成了，节奏不错。" : "今天还没有排任务，先把要紧的事记下来。"}
              </li>
            )}
          </ol>
          {!!activeShown.length && (
            <div className="sideremind" aria-live="polite">
              <div className="sideremind-head">
                <b>提醒 {activeShown.length} 项</b>
                <button onClick={() => setShown([])}>全部知道了</button>
              </div>
              {reminders
                .filter((item) => activeShown.includes(item.key))
                .map((item) => (
                  <div key={item.key} className="reminder">
                    <strong>
                      {item.time} · {sayLeft(item.left)}
                    </strong>
                    <span>{item.title}</span>
                    <button
                      onClick={() => setShown((keys) => keys.filter((key) => key !== item.key))}
                    >
                      知道了
                    </button>
                  </div>
                ))}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
