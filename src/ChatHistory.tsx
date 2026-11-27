import { useEffect, useRef } from "react";
import type { ChatMessage } from "../shared/chat.ts";

const examplePrompts = ["我有哪些任务？", "今天该怎么安排？"];

interface ChatHistoryProps {
  messages: ChatMessage[];
  pending: boolean;
  onSelectPrompt: (prompt: string) => void;
  onRemove?: (index: number) => void;
}

export function ChatHistory({ messages, pending, onSelectPrompt, onRemove }: ChatHistoryProps) {
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [messages, pending]);

  return (
    <div className="scroll" ref={viewport}>
      {messages.length === 0 ? (
        <section className="welcome">
          <img src="/logo.png" alt="" />
          <h1>小明智能体</h1>
          <p>今天有什么待办？</p>
          <div className="examples">
            {examplePrompts.map((prompt) => (
              <button key={prompt} onClick={() => onSelectPrompt(prompt)}>
                {prompt}
                <span aria-hidden="true">↗</span>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <div className="thread" role="log" aria-label="对话记录" aria-live="polite">
          {messages.map((message, index) => (
            <div key={index} className={`message ${message.role}`}>
              <small>{message.role === "user" ? "你" : "小明智能体"}</small>
              {onRemove && (
                <button
                  type="button"
                  className="drop"
                  aria-label="删除这条消息"
                  title="删除这条消息"
                  onClick={() => onRemove(index)}
                >
                  ×
                </button>
              )}
              <div>
                {message.role === "assistant" && /^【(?:待办|已完成)】/.test(message.content)
                  ? message.content.split("\n").map((line, index) => {
                      const match = line.match(/^【(待办|已完成)】(.*)$/);
                      return (
                        <div key={index} className="agenda-line">
                          {match ? (
                            <>
                              <span
                                className={
                                  "agenda-status " + (match[1] === "待办" ? "open" : "done")
                                }
                              >
                                {match[1]}
                              </span>
                              {match[2]}
                            </>
                          ) : (
                            line
                          )}
                        </div>
                      );
                    })
                  : message.content}
              </div>
            </div>
          ))}
          {pending && <p role="status">正在回复…</p>}
        </div>
      )}
    </div>
  );
}
