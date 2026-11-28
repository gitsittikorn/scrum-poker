import {
  db,
  ref,
  set,
  remove,
  push,
  query,
  limitToLast,
  serverTimestamp,
  onChildAdded,
  onChildChanged,
  onValue,
  off,
} from "./firebase";
import { state } from "./state";
import type { ChatMessage } from "./types";
import {
  btnChatSend,
  chatPanel,
  chatMessages,
  chatInput,
  chatUnreadBadge,
  chatTyping,
  chatReplyBar,
  replyToName,
  replyToText,
  emojiPicker,
} from "./dom";
import { EMOJIS } from "./constants";
import { CHAT_MESSAGE_LIMIT, FLOATING_EMOJI_DURATION_MS, TYPING_TIMEOUT_MS, TYPING_DISPLAY_MS, FEATURES } from "./config";
import { can } from "./permissions/session";
import { escapeHtml, formatChatTime } from "./utils";
import {
  renderReactPickerBar,
  animateFloatingEmoji,
  renderMessageReactions,
  reactionBadgeHtml,
} from "./reactions";
import { initSoundListener, destroySoundListener } from "./sounds";

let chatOpen = false;
let chatUnread = 0;
let chatListenerQuery: ReturnType<typeof query> | null = null;
let typingListenerRef: ReturnType<typeof ref> | null = null;
let typingTimeout: ReturnType<typeof setTimeout> | null = null;
const renderedMsgIds = new Set<string>();
let emojiPickerOpen = false;
let replyTo: { msgId: string; senderName: string; text: string } | null = null;
let liveReactionListenerRef: ReturnType<typeof query> | null = null;
const messageCache = new Map<string, { senderName: string; text: string }>();

/** Timestamp when user joined — messages before this are hidden */
let joinedAt = 0;

export function toggleChat(): void {
  // chat_read = UI restriction (ปุ่มถูกซ่อนแล้วผ่าน applyFeatureFlags — กันเรียกตรง
  // ผ่าน console/keyboard เหลือ) · หมายเหตุ: Firebase ยังส่งข้อมูลมาถึงเครื่อง
  // (ไม่มี server-side read protection) — เป็นการจำกัดหน้า UI ไม่ใช่ confidentiality
  if (!can("chat_read")) return;
  chatOpen = !chatOpen;
  chatPanel.classList.toggle("open", chatOpen);
  if (chatOpen) {
    chatUnread = 0;
    updateChatUnread();
    syncChatInputState();
    chatInput.focus();
    scrollChatToBottom();
  }
}

/** ปุ่มส่ง/ช่องพิมพ์ — disable เมื่อไม่มีสิทธิ์ chat_send (ยังอ่านได้)
 *  export ให้ room.ts เรียกตอน permission เปลี่ยนแบบ real-time */
export function syncChatInputState(): void {
  const allowed = can("chat_send");
  chatInput.disabled = !allowed;
  btnChatSend.disabled = !allowed;
  chatInput.placeholder = allowed
    ? "พิมพ์ข้อความ..."
    : "คุณไม่มีสิทธิ์ส่งข้อความในห้องนี้";
}

/** Force-close chat panel and reset state — called when chat feature is disabled */
export function forceCloseChat(): void {
  chatOpen = false;
  chatPanel.classList.remove("open");
}

function updateChatUnread(): void {
  if (chatUnread > 0) {
    chatUnreadBadge.textContent = String(chatUnread > 99 ? "99+" : chatUnread);
    chatUnreadBadge.classList.remove("hidden");
  } else {
    chatUnreadBadge.classList.add("hidden");
  }
}

export function initChat(isReinit = false): void {
  destroyChat();
  // On fresh join: only show messages from now on.
  // On feature-toggle reinit (isReinit): show all messages.
  joinedAt = isReinit ? 0 : Date.now() - 2000; // 2 s buffer for clock skew
  renderedMsgIds.clear();
  messageCache.clear();
  chatMessages.innerHTML = "";
  chatUnread = 0;
  updateChatUnread();
  renderEmojiPicker();
  renderReactPickerBar();
  syncChatInputState(); // สิทธิ์ chat_send อาจต่างจากรอบก่อน (per-room/per-member)

  // Sound listener — only if sound feature enabled
  if (FEATURES.sound) initSoundListener();

  // Chat messages + typing — only if chat feature enabled
  if (FEATURES.chat) {
    const messagesQuery = query(
      ref(db, `rooms/${state.currentRoom}/messages`),
      limitToLast(CHAT_MESSAGE_LIMIT)
    );
    chatListenerQuery = messagesQuery;

    onChildAdded(messagesQuery, (snap) => {
      const msg = snap.val() as ChatMessage;
      const msgId = snap.key!;
      if (renderedMsgIds.has(msgId)) return;
      // Filter: hide messages from before the user joined
      if (joinedAt > 0 && msg.timestamp && msg.timestamp < joinedAt) return;
      renderedMsgIds.add(msgId);
      renderChatMessage(msg, msgId);

      if (!chatOpen && msg.type === "user" && msg.senderUid !== state.currentUid) {
        chatUnread++;
        updateChatUnread();
      }
      scrollChatToBottom();
    });

    onChildChanged(messagesQuery, (snap) => {
      const msg = snap.val() as ChatMessage;
      const msgId = snap.key!;
      renderMessageReactions(msgId, msg.reactions || null);
    });

    const typingRef = ref(db, `rooms/${state.currentRoom}/typing`);
    typingListenerRef = typingRef;
    onValue(typingRef, (snap) => {
      const typing = snap.val() as Record<
        string,
        { name: string; timestamp: number }
      > | null;
      if (!typing) {
        chatTyping.classList.add("hidden");
        return;
      }
      const now = Date.now();
      const names = Object.entries(typing)
        .filter(([uid, v]) => uid !== state.currentUid && now - v.timestamp < TYPING_DISPLAY_MS)
        .map(([, v]) => v.name);
      if (names.length === 0) {
        chatTyping.classList.add("hidden");
      } else {
        chatTyping.classList.remove("hidden");
        chatTyping.textContent =
          names.length === 1
            ? `${names[0]} กำลังพิมพ์...`
            : `${names.join(", ")} กำลังพิมพ์...`;
      }
    });
  } // end FEATURES.chat

  // Live reactions — only if react feature enabled
  if (FEATURES.react) {
    const liveReactionQuery = query(
      ref(db, `rooms/${state.currentRoom}/liveReactions`),
      limitToLast(20)
    );
    liveReactionListenerRef = liveReactionQuery;
    onChildAdded(liveReactionQuery, (snap) => {
      const data = snap.val();
      if (data) {
        // Skip own reactions — already shown locally on click
        if (data.senderUid !== state.currentUid) {
          animateFloatingEmoji(data.emoji, data.senderName);
        }
        // จับ room ตอนนี้เลย — ถ้าอ่าน state ตอน timer ยิง (ผ่านไป N วิ) ผู้ใช้อาจ
        // ย้ายห้องไปแล้ว จะไปลบ key ของห้องเก่าไม่ถูก (ค้างใน RTDB จนห้องถูกล้าง)
        const room = state.currentRoom;
        const key = snap.key;
        setTimeout(() => {
          if (room && key) remove(ref(db, `rooms/${room}/liveReactions/${key}`));
        }, FLOATING_EMOJI_DURATION_MS);
      }
    });
  } // end FEATURES.react
}

export function destroyChat(): void {
  if (chatListenerQuery) {
    off(chatListenerQuery);
    chatListenerQuery = null;
  }
  if (typingListenerRef) {
    off(typingListenerRef);
    typingListenerRef = null;
  }
  if (liveReactionListenerRef) {
    off(liveReactionListenerRef);
    liveReactionListenerRef = null;
  }
  clearTypingTimeout();
  renderedMsgIds.clear();
  messageCache.clear();
  cancelReply();
  destroySoundListener();
  chatMessages.innerHTML = "";
  chatOpen = false;
  chatPanel.classList.remove("open");
  chatUnread = 0;
  updateChatUnread();
}

function renderChatMessage(msg: ChatMessage, msgId: string): void {
  const div = document.createElement("div");
  div.className = "chat-msg";
  div.dataset.msgId = msgId;

  if (msg.type === "system") {
    div.classList.add("system");
    div.innerHTML = `
      <div class="chat-msg-bubble">${escapeHtml(msg.text)}</div>
      <div class="chat-msg-meta"><span class="chat-msg-time">${formatChatTime(msg.timestamp)}</span></div>
    `;
  } else {
    const isSelf = msg.senderUid === state.currentUid;
    div.classList.add(isSelf ? "self" : "other");
    div.style.position = "relative";
    messageCache.set(msgId, { senderName: msg.senderName, text: msg.text });

    let replyRefHtml = "";
    if (msg.replyTo) {
      const truncated =
        msg.replyTo.text.length > 50
          ? msg.replyTo.text.slice(0, 50) + "..."
          : msg.replyTo.text;
      replyRefHtml = `<div class="chat-msg-reply-ref">
        <span class="reply-ref-name">${escapeHtml(msg.replyTo.senderName)}</span>
        <span class="reply-ref-text">${escapeHtml(truncated)}</span>
      </div>`;
    }

    let reactionsHtml = "";
    if (msg.reactions && Object.keys(msg.reactions).length > 0) {
      reactionsHtml = `<div class="chat-msg-reactions">${
        Object.entries(msg.reactions)
          .map(([emoji, users]) => reactionBadgeHtml(emoji, users as Record<string, string>, msgId))
          .join("")
      }</div>`;
    }

    div.innerHTML = `
      ${!isSelf ? `<div class="chat-msg-sender ${msg.senderRole}">${escapeHtml(msg.senderName)}</div>` : ""}
      <div class="chat-msg-bubble">${replyRefHtml}${escapeHtml(msg.text)}</div>
      ${reactionsHtml}
      <div class="chat-msg-meta">
        <span class="chat-msg-time">${formatChatTime(msg.timestamp)}</span>
        <button class="btn-reply" title="Reply">Reply</button>
        <button class="btn-react-msg" title="React">😊</button>
      </div>
    `;
  }

  chatMessages.appendChild(div);
}

function scrollChatToBottom(): void {
  requestAnimationFrame(() => {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  });
}

export async function sendChatMessage(): Promise<void> {
  if (!FEATURES.chat) return;
  // ไม่มีสิทธิ์ chat_send → เงียบ ๆ return (ปุ่ม/ช่องพิมพ์ถูก disable ไว้แล้ว
  // ผ่าน syncChatInputState — เหลือกันเรียกตรงผ่าน console/devtools เท่านั้น)
  if (!can("chat_send")) return;
  const text = chatInput.value.trim();
  if (!text || !state.currentRoom || !state.currentUser) return;

  // เคลียร์ input ไว้ก่อน ( optimistic — ให้พิมพ์ต่อได้ทันที) แต่ถ้าเขียนลง
  // Firebase พัง ต้องกู้ข้อความคืนเข้าช่อง input — ไม่งั้นข้อความหายเงียบ ๆ
  chatInput.value = "";
  const replySnapshot = replyTo;
  clearTypingTimeout();
  remove(ref(db, `rooms/${state.currentRoom}/typing/${state.currentUid}`));

  const msgData: Record<string, unknown> = {
    text,
    senderName: state.currentUser.name,
    senderUid: state.currentUser.uid,
    senderRole: state.currentRole || "dev",
    type: "user",
    timestamp: serverTimestamp(),
  };

  if (replyTo) {
    msgData.replyTo = { msgId: replyTo.msgId, senderName: replyTo.senderName, text: replyTo.text };
    cancelReply();
  }

  try {
    await set(push(ref(db, `rooms/${state.currentRoom}/messages`)), msgData);
  } catch (err) {
    console.error("[chat] send message failed:", err);
    // กู้คืนเฉพาะเมื่อผู้ใช้ยังไม่ได้พิมพ์ข้อความใหม่ทับ (กันเขียนทับงานที่กำลังพิมพ์)
    if (chatInput.value === "") {
      chatInput.value = text;
      // กู้ reply ที่ถูก cancel ไปแล้วกลับเข้าแถบอ้างอิง (setReply ใช้ไม่ได้ —
      // ข้อความต้นทางไม่เคยถูก render จึงไม่มีใน messageCache)
      if (replySnapshot) {
        replyTo = replySnapshot;
        replyToName.textContent = replySnapshot.senderName;
        replyToText.textContent =
          replySnapshot.text.length > 60 ? replySnapshot.text.slice(0, 60) + "..." : replySnapshot.text;
        chatReplyBar.classList.remove("hidden");
      }
    }
  }
}

export async function sendSystemMessage(text: string): Promise<void> {
  if (!state.currentRoom) return;
  await set(push(ref(db, `rooms/${state.currentRoom}/messages`)), {
    text,
    senderName: "",
    senderUid: "",
    senderRole: "",
    type: "system",
    timestamp: serverTimestamp(),
  });
}

export function handleChatTyping(): void {
  if (!FEATURES.chat) return;
  if (!state.currentRoom || !state.currentUid || !state.currentUser) return;
  set(ref(db, `rooms/${state.currentRoom}/typing/${state.currentUid}`), {
    name: state.currentUser.name,
    timestamp: { ".sv": "timestamp" },
  });

  clearTypingTimeout();
  typingTimeout = setTimeout(() => {
    if (state.currentRoom && state.currentUid) {
      remove(ref(db, `rooms/${state.currentRoom}/typing/${state.currentUid}`));
    }
  }, TYPING_TIMEOUT_MS);
}

function clearTypingTimeout(): void {
  if (typingTimeout) {
    clearTimeout(typingTimeout);
    typingTimeout = null;
  }
}

function renderEmojiPicker(): void {
  emojiPicker.innerHTML = EMOJIS.map(
    (e) => `<button class="emoji-item" data-emoji="${e}">${e}</button>`
  ).join("");
}

export function toggleEmojiPicker(): void {
  emojiPickerOpen = !emojiPickerOpen;
  emojiPicker.classList.toggle("hidden", !emojiPickerOpen);
}

export function insertEmoji(emoji: string): void {
  const start = chatInput.selectionStart ?? chatInput.value.length;
  const end = chatInput.selectionEnd ?? chatInput.value.length;
  const before = chatInput.value.slice(0, start);
  const after = chatInput.value.slice(end);
  chatInput.value = before + emoji + after;
  chatInput.selectionStart = chatInput.selectionEnd = start + emoji.length;
  chatInput.focus();
  emojiPicker.classList.add("hidden");
  emojiPickerOpen = false;
}

export function setReply(msgId: string): void {
  const cached = messageCache.get(msgId);
  if (!cached) return;
  replyTo = { msgId, senderName: cached.senderName, text: cached.text };
  replyToName.textContent = cached.senderName;
  replyToText.textContent =
    cached.text.length > 60 ? cached.text.slice(0, 60) + "..." : cached.text;
  chatReplyBar.classList.remove("hidden");
  chatInput.focus();
}

export function cancelReply(): void {
  replyTo = null;
  chatReplyBar.classList.add("hidden");
}

export function handleEmojiPickerOutsideClick(target: HTMLElement): void {
  if (emojiPickerOpen && !target.closest(".emoji-wrapper")) {
    emojiPicker.classList.add("hidden");
    emojiPickerOpen = false;
  }
}
