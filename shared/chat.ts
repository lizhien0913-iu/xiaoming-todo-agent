import { z } from "zod";

const messageSchema = z.object({
  id: z.string().max(80).optional(),
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1),
});

export type ChatMessage = z.infer<typeof messageSchema>;

export const chatRequestSchema = z.object({
  messages: z
    .array(messageSchema)
    .max(60)
    .min(1)
    .refine((messages) => messages.at(-1)?.role === "user"),
});
