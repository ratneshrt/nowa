import "dotenv/config";
import { nanoid } from "nanoid";
import { Telegraf, Context } from "telegraf";
import {
  getLastDeletedPosts,
  getLastPosts,
  getMomentByTelegramMessageId,
  getMomentByUid,
  getPostByUid,
  getPostTotals,
  insertNewPost,
  restorePost,
  softDeletePost,
  softDeletePostByUid,
  updateMomentCaption,
  updatePostContent,
  updatePostContentByUid,
} from "../db/db-ops";
import {
  LocationError,
  current as currentLocation,
  forget as forgetLocation,
  rename as renameLocation,
  setFromCoords,
  setFromQuery,
} from "../location/location";
import { toDataUrl } from "../moments/image";
import {
  MomentDeps,
  MomentError,
  createMoment,
  normaliseCaption,
  removeMoment,
} from "../moments/moments";

type AllowedUserMap = Record<string, true>;

function parseAllowedUsernames(raw: string): AllowedUserMap {
  const map: AllowedUserMap = {};
  raw
    .split(",")
    .map((username) => username.trim().toLowerCase())
    .filter(Boolean)
    .forEach((username) => {
      map[username] = true;
    });
  return map;
}

const KNOWN_COMMANDS = new Set(["delete", "which", "last", "restore", "trash", "stats", "loc"]);

type ReferenceableMessage = {
  message_id: number;
  text?: string;
  date?: number;
  reply_to_message?: ReferenceableMessage;
};

function isUserAllowed(ctx: Context, allowedUsers: AllowedUserMap): boolean {
  const username = ctx.from?.username?.toLowerCase();
  if (!username) return false;
  return Boolean(allowedUsers[username]);
}

function isReplyMessage(ctx: Context): boolean {
  const message = ctx.message;
  if (!message) return false;
  return Boolean("reply_to_message" in message && message.reply_to_message);
}

function isCommandMessage(ctx: Context): boolean {
  const message = ctx.message;
  if (!message || !("text" in message)) return false;
  const entities = message.entities ?? [];
  return entities.some(
    (entity) => entity.type === "bot_command" && entity.offset === 0
  );
}

function parseCommandName(ctx: Context): string | null {
  const message = ctx.message;
  if (!message || !("text" in message)) return null;
  const entities = message.entities ?? [];
  const commandEntity = entities.find(
    (entity) => entity.type === "bot_command" && entity.offset === 0
  );
  if (!commandEntity) return null;
  const raw = message.text.slice(
    commandEntity.offset + 1,
    commandEntity.offset + commandEntity.length
  );
  return raw.split("@")[0].toLowerCase();
}

function parseCommandArg(ctx: Context): string | null {
  const message = ctx.message;
  if (!message || !("text" in message)) return null;
  const entities = message.entities ?? [];
  const commandEntity = entities.find(
    (entity) => entity.type === "bot_command" && entity.offset === 0
  );
  if (!commandEntity) return null;
  const after = message.text
    .slice(commandEntity.offset + commandEntity.length)
    .trim();
  return after.length > 0 ? after : null;
}

function getReplyTarget(
  message: Context["message"]
): ReferenceableMessage | null {
  if (
    message &&
    typeof message === "object" &&
    "reply_to_message" in message
  ) {
    const candidate = (message as { reply_to_message?: unknown })
      .reply_to_message;
    if (
      candidate &&
      typeof candidate === "object" &&
      "message_id" in candidate
    ) {
      return candidate as ReferenceableMessage;
    }
  }
  return null;
}

function isOriginalPostReference(
  message: ReferenceableMessage | null
): boolean {
  if (!message) return false;
  return !message.reply_to_message;
}

function getMessageText(message: Context["message"]): string | null {
  if (message && "text" in message && typeof message.text === "string") {
    const trimmed = message.text.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function formatBotTimestamp(date: Date): string {
  const day = date.getUTCDate().toString().padStart(2, "0");
  const month = (date.getUTCMonth() + 1).toString().padStart(2, "0");
  const year = date.getUTCFullYear().toString().slice(2);
  const hours = date.getUTCHours().toString().padStart(2, "0");
  const minutes = date.getUTCMinutes().toString().padStart(2, "0");
  return `${day}/${month}/${year} ${hours}:${minutes}`;
}

function formatPostMessage(content: string, createdAt: Date, uid: string): string {
  return `${content}\n-- ${formatBotTimestamp(createdAt)} | ${uid}`;
}

function formatAuthor(ctx: Context): string {
  if (ctx.from?.username) return `@${ctx.from.username}`;
  if (ctx.from?.first_name || ctx.from?.last_name) {
    return `${ctx.from?.first_name ?? ""} ${ctx.from?.last_name ?? ""}`.trim();
  }
  return `user-${ctx.from?.id ?? "unknown"}`;
}

function formatTimestamp(ctx: Context): string {
  const unixSeconds = ctx.message?.date;
  if (unixSeconds) {
    return new Date(unixSeconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

async function sendMessage(
  ctx: Context,
  chatId: number | string | undefined,
  replyToMessageId: number,
  text: string
): Promise<void> {
  if (chatId === undefined) {
    await ctx.reply(text);
    return;
  }
  await ctx.telegram.sendMessage(chatId, text, {
    reply_to_message_id: replyToMessageId,
    allow_sending_without_reply: true,
  } as Record<string, unknown>);
}

async function downloadTelegramFile(
  ctx: Context,
  botToken: string,
  fileId: string
): Promise<Uint8Array> {
  const file = await ctx.telegram.getFile(fileId);
  if (!file.file_path) throw new Error("telegram returned no file_path");
  const res = await fetch(`https://api.telegram.org/file/bot${botToken}/${file.file_path}`);
  if (!res.ok) throw new Error(`telegram file download failed: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

// A reply targets a moment if it replies to the photo itself, or to the bot's
// "<uid> | moment posted" confirmation.
async function findRepliedMoment(target: ReferenceableMessage) {
  const byMessage = await getMomentByTelegramMessageId(target.message_id);
  if (byMessage) return byMessage;
  const uid = target.text?.match(/^([A-Za-z0-9_-]{10}) \| moment/)?.[1];
  return uid ? getMomentByUid(uid) : null;
}

// Lets the bot tell the site to re-render /now after a location change.
export type SiteDeps = { refreshNow: () => Promise<void> };

const LOC_HELP = [
  "/loc <place>  set where I am (/loc banaras, /loc paris, texas)",
  "/loc name <name>  rename it on the site",
  "/loc delete  remove it",
  "/loc  show it",
  "or share a location from 📎",
].join("\n");

// /loc: set, rename, delete or show where I am on the /now map.
async function locationCommand(arg: string | null, site?: SiteDeps): Promise<string> {
  try {
    if (!arg) {
      const cur = await currentLocation();
      return cur ? `${cur.label} | ${cur.place} · ${cur.timezone}` : `no location set\n\n${LOC_HELP}`;
    }
    const [verb, ...rest] = arg.split(/\s+/);
    const word = verb.toLowerCase();
    if (word === "help") return LOC_HELP;
    if (word === "delete" || word === "rm" || word === "clear") {
      const n = await forgetLocation();
      await site?.refreshNow();
      return n ? "location deleted | the map shows just the visitor now" : "no location to delete";
    }
    if (word === "name" || word === "rename") {
      const loc = await renameLocation(rest.join(" "));
      await site?.refreshNow();
      return `${loc.label} | renamed · ${loc.place}`;
    }
    const { location, others } = await setFromQuery(arg, "tg");
    await site?.refreshNow();
    const alt = others.length ? `\nnot it? try ${others.map((o) => `"/loc ${o.place}"`).join(" or ")}` : "";
    return `${location.label} | ${location.place} · ${location.timezone}${alt}`;
  } catch (error) {
    if (error instanceof LocationError) return `error | ${error.message}`;
    throw error;
  }
}

function attachMessageHandlers(
  bot: Telegraf,
  allowedUsers: AllowedUserMap,
  botToken: string,
  moments?: MomentDeps,
  site?: SiteDeps
): void {
  bot.on("message", async (ctx) => {
    if (!isUserAllowed(ctx, allowedUsers)) {
      console.warn(
        "Unauthorized message from",
        ctx.from?.username ?? ctx.from?.id ?? "unknown user"
      );
      await ctx.reply("unauthorized");
      return;
    }

    const incomingMessage = ctx.message;
    if (!incomingMessage) {
      console.warn("Received message update without message payload.");
      return;
    }

    const chatId = ctx.chat?.id;
    const timestamp = formatTimestamp(ctx);
    const authorLabel = formatAuthor(ctx);
    const content =
      "text" in incomingMessage
        ? incomingMessage.text
        : JSON.stringify(incomingMessage, null, 2);

    console.log(
      `[${timestamp}] message #${incomingMessage.message_id} from ${authorLabel}:`,
      content
    );

    const replyTarget = getReplyTarget(incomingMessage);
    let response = "no action taken";

    try {
      if ("photo" in incomingMessage && incomingMessage.photo.length > 0) {
        if (!moments) {
          response = "error | moments are not available in this environment";
        } else {
          const sizes = incomingMessage.photo;
          const full = sizes[sizes.length - 1];
          const thumb = sizes[0];
          // Telegram's smallest rendition (~90px) doubles as the blur-up placeholder.
          const [bytes, thumbBytes] = await Promise.all([
            downloadTelegramFile(ctx, botToken, full.file_id),
            thumb.file_unique_id !== full.file_unique_id
              ? downloadTelegramFile(ctx, botToken, thumb.file_id)
              : Promise.resolve(null),
          ]);
          const row = await createMoment(moments, {
            bytes,
            caption: normaliseCaption(incomingMessage.caption),
            lqip: thumbBytes ? toDataUrl(thumbBytes, "image/jpeg") : null,
            origin: "tg",
            telegramMessageId: incomingMessage.message_id,
            timestamp: new Date(incomingMessage.date * 1000),
          });
          response = row
            ? `${row.uid} | moment posted`
            : "error | moment already exists for this message";
        }
        await sendMessage(ctx, chatId, incomingMessage.message_id, response);
        return;
      }

      if ("location" in incomingMessage && incomingMessage.location) {
        const { latitude, longitude } = incomingMessage.location;
        const loc = await setFromCoords(latitude, longitude, "tg");
        await site?.refreshNow();
        response = `${loc.label} | ${loc.place} · ${loc.timezone}\nrename it with /loc name <name>`;
        await sendMessage(ctx, chatId, incomingMessage.message_id, response);
        return;
      }

      if (isCommandMessage(ctx)) {
        const commandName = parseCommandName(ctx);
        const commandArg = parseCommandArg(ctx);

        if (!commandName || !KNOWN_COMMANDS.has(commandName)) {
          response = "error | command not found";
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }

        if (commandName === "delete") {
          if (commandArg) {
            const deleted = await softDeletePostByUid(commandArg);
            const deletedMoment =
              !deleted && moments ? await removeMoment(moments, commandArg) : null;
            response = deleted
              ? `${deleted.uid} | deleted`
              : deletedMoment
                ? `${deletedMoment.uid} | moment deleted`
                : "error | post not found";
          } else if (replyTarget) {
            const repliedMoment = moments ? await findRepliedMoment(replyTarget) : null;
            if (repliedMoment && moments) {
              await removeMoment(moments, repliedMoment.uid);
              response = `${repliedMoment.uid} | moment deleted`;
            } else if (!isOriginalPostReference(replyTarget)) {
              response = "error | reply to the original post to delete";
            } else {
              const deleted = await softDeletePost({
                targetTelegramMessageId: replyTarget.message_id,
                deletedAt: new Date(),
              });
              response = deleted
                ? `${deleted.uid} | deleted`
                : "error | post not found";
            }
          } else {
            response = "error | reply to a post or provide a post id";
          }
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }

        if (commandName === "which") {
          if (!commandArg) {
            response = "error | provide a post id";
            await sendMessage(ctx, chatId, incomingMessage.message_id, response);
            return;
          }
          const post = await getPostByUid(commandArg);
          if (!post) {
            response = "post not found";
          } else if (post.deleted) {
            response = "post is deleted";
          } else {
            response = formatPostMessage(post.content, post.createdAt, post.uid);
          }
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }

        if (commandName === "loc") {
          response = await locationCommand(commandArg, site);
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }

        if (commandName === "last") {
          const n = commandArg ? Math.min(parseInt(commandArg, 10) || 1, 10) : 1;
          const lastPosts = await getLastPosts(n);
          if (lastPosts.length === 0) {
            await sendMessage(ctx, chatId, incomingMessage.message_id, "no posts found");
            return;
          }
          for (const post of lastPosts) {
            await sendMessage(
              ctx,
              chatId,
              incomingMessage.message_id,
              formatPostMessage(post.content, post.createdAt, post.uid)
            );
          }
          return;
        }

        if (commandName === "restore") {
          if (!commandArg) {
            response = "error | provide a post id";
            await sendMessage(ctx, chatId, incomingMessage.message_id, response);
            return;
          }
          const restored = await restorePost(commandArg);
          response = restored
            ? `${restored.uid} | restored`
            : "error | post not found";
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }

        if (commandName === "stats") {
          const totals = await getPostTotals();
          response = `total : ${totals.total}\ndeleted : ${totals.deleted}\nvisible : ${totals.visible}`;
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }

        if (commandName === "trash") {
          const n = commandArg ? Math.min(parseInt(commandArg, 10) || 1, 10) : 1;
          const deletedPosts = await getLastDeletedPosts(n);
          if (deletedPosts.length === 0) {
            await sendMessage(ctx, chatId, incomingMessage.message_id, "no deleted posts");
            return;
          }
          for (const post of deletedPosts) {
            await sendMessage(
              ctx,
              chatId,
              incomingMessage.message_id,
              formatPostMessage(post.content, post.createdAt, post.uid)
            );
          }
          return;
        }
      } else if (replyTarget) {
        const newContent = getMessageText(incomingMessage);
        const editorId = ctx.from?.id;
        const repliedMoment = moments ? await findRepliedMoment(replyTarget) : null;
        if (repliedMoment && moments) {
          if (!newContent) {
            response = "error | caption reply must include text";
          } else {
            const updated = await updateMomentCaption(
              repliedMoment.uid,
              normaliseCaption(newContent)
            );
            if (updated) await moments.notifySite();
            response = updated
              ? `${updated.uid} | moment caption updated`
              : "error | moment not found";
          }
          await sendMessage(ctx, chatId, incomingMessage.message_id, response);
          return;
        }
        if (!newContent) {
          response = "error | edit reply must include text content";
        } else if (typeof editorId !== "number") {
          response = "error | missing editor id";
        } else {
          const editedAt =
            typeof incomingMessage.date === "number"
              ? new Date(incomingMessage.date * 1000)
              : new Date();

          // To edit: reply to your own original status message.
          // We look up the post by the replied-to message's telegram_message_id.
          // Also support replying to /last output (uid at end: "content\n-- time | uid")
          const replyText = replyTarget.text ?? "";
          const uidFromEnd = replyText.match(/\|\s*([A-Za-z0-9_-]+)\s*$/m)?.[1] ?? null;

          let edited;
          if (uidFromEnd) {
            edited = await updatePostContentByUid({
              uid: uidFromEnd,
              newContent,
              editedBy: editorId,
              editedAt,
            });
          } else {
            // Reply to own original message → look up by telegram_message_id
            edited = await updatePostContent({
              targetTelegramMessageId: replyTarget.message_id,
              newContent,
              editedBy: editorId,
              editedAt,
            });
          }
          response = edited ? `${edited.uid} | updated` : "error | post not found";
        }
        await sendMessage(ctx, chatId, incomingMessage.message_id, response);
        return;
      } else {
        const telegramMessageId = incomingMessage.message_id;
        const authorTelegramId = ctx.from?.id;
        const text = getMessageText(incomingMessage);
        const messageDate =
          typeof incomingMessage.date === "number"
            ? new Date(incomingMessage.date * 1000)
            : new Date();

        if (!text) {
          response = "error | message must contain text";
        } else if (typeof telegramMessageId !== "number") {
          response = "error | could not read message id";
        } else {
          const uid = nanoid(10);
          const inserted = await insertNewPost({
            uid,
            telegramMessageId,
            authorTelegramId,
            content: text,
            timestamp: messageDate,
            origin: "tg",
          });
          response = inserted
            ? `${inserted.uid} | inserted successfully`
            : "error | post already exists for this message";
        }
        await sendMessage(ctx, chatId, incomingMessage.message_id, response);
        return;
      }
    } catch (error) {
      if (error instanceof MomentError) {
        await sendMessage(ctx, chatId, incomingMessage.message_id, `error | ${error.message}`);
        return;
      }
      console.error("Failed to process message:", error);
      response = "error | internal error, please retry";
      await sendMessage(ctx, chatId, incomingMessage.message_id, response);
    }
  });
}

// For production (CF Workers webhook mode): create a configured bot instance
// without starting long polling. The caller is responsible for calling
// bot.handleUpdate(update) per incoming Telegram update.
export function createBot(
  token: string,
  allowedUsernamesStr: string,
  moments?: MomentDeps,
  site?: SiteDeps
): Telegraf {
  const allowedUsers = parseAllowedUsernames(allowedUsernamesStr);
  const bot = new Telegraf(token);
  attachMessageHandlers(bot, allowedUsers, token, moments, site);
  return bot;
}

// For local dev: start the bot with long polling.
export async function startLoggingBot(): Promise<void> {
  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    throw new Error(
      "BOT_TOKEN is missing. Set it in your environment to run the bot."
    );
  }

  const allowedUsers = parseAllowedUsernames(process.env.ALLOWED_USERNAMES ?? "");
  const bot = new Telegraf(botToken);
  attachMessageHandlers(bot, allowedUsers, botToken);

  await bot.launch();
  console.log("Telegraf bot is running (long polling). Press Ctrl+C to stop.");

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, stopping bot...`);
    bot.stop(signal);
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  startLoggingBot().catch((error) => {
    console.error("Bot failed to start:", error);
    process.exitCode = 1;
  });
}
