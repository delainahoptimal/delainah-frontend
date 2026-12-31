"use client";

import {
  AlertTriangle,
  AudioLines,
  Check,
  Clock3,
  Headphones,
  LoaderCircle,
  Mic,
  MicOff,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Volume2,
  Wifi,
  WifiOff,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ApiError, apiRequest, errorMessage } from "@/lib/api";
import type { RoleGrant, SessionUser } from "@/lib/api";
import { createUuid } from "@/lib/uuid";
import {
  isEncryptedOfflineQueueAvailable,
  readOfflineEntries,
  removeOfflineEntry,
  storeOfflineEntry,
} from "@/lib/offline-queue";
import type { OfflineEntry } from "@/lib/offline-queue";

type Row = Record<string, unknown>;
type Session = { user: SessionUser; roles: RoleGrant[]; permissions: string[]; permissionError?: boolean };
type Language = {
  code: string;
  native_name: string;
  english_name?: string;
  status?: string;
  features?: string[] | Record<string, boolean>;
};
type Conversation = { id: string; title?: string; language_code?: string; updated_at?: string };
type Message = {
  id: string;
  server_id?: string;
  role: "user" | "assistant";
  voice?: boolean;
  content: string;
  created_at?: string;
  sources?: Row[];
  audio_url?: string;
  audio_error?: string;
  feedback?: string;
};
type JobResponse = {
  job_id?: string;
  message_id?: string;
  answer?: string;
  content?: string;
  transcript?: string;
  sources?: Row[];
  audio_url?: string;
  job?: { id?: string };
  message?: { id?: string; answer?: string; content?: string; audio_url?: string; sources?: Row[] };
};
type Props = { session: Session; onToast: (message: string) => void };

function objectRows(payload: unknown): Row[] {
  if (Array.isArray(payload)) return payload.filter((item): item is Row => Boolean(item) && typeof item === "object");
  if (payload && typeof payload === "object" && Array.isArray((payload as Row).results)) {
    return ((payload as Row).results as unknown[]).filter((item): item is Row => Boolean(item) && typeof item === "object");
  }
  return [];
}

function value(record: Row, ...keys: string[]) {
  for (const key of keys) {
    const found = record[key];
    if (found !== null && found !== undefined && found !== "") return String(found);
  }
  return "";
}

function messageRows(payload: unknown): Message[] {
  const record = payload && typeof payload === "object" ? payload as Row : {};
  const nested = Array.isArray(record.messages) ? record.messages : Array.isArray(record.results) ? record.results : [];
  return nested.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Row;
    const role = value(row, "role", "sender").toLowerCase();
    const content = value(row, "answer", "content", "text", "transcript");
    if (role !== "user" && role !== "assistant" || !content) return [];
    return [{
      id: value(row, "id", "message_id") || `history-${index}`,
      server_id: value(row, "server_id", "message_id") || undefined,
      role,
      content,
      created_at: value(row, "created_at"),
      sources: Array.isArray(row.sources) ? row.sources as Row[] : [],
      audio_url: value(row, "audio_url") || undefined,
    }];
  });
}

function supportsFeature(language: Language | undefined, feature: string) {
  if (!language?.features) return true;
  const backendFeature = {
    voice_input: "ASR",
    voice_output: "TTS",
    text_input: "TEXT",
  }[feature] ?? feature;
  if (Array.isArray(language.features)) {
    return language.features.includes(feature) || language.features.includes(backendFeature);
  }
  return language.features[feature] !== undefined
    ? Boolean(language.features[feature])
    : Boolean(language.features[backendFeature]);
}

function eventPayload(data: string): Row {
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed && typeof parsed === "object" ? parsed as Row : { text: String(parsed) };
  } catch {
    return { text: data };
  }
}

function eventText(payload: Row, ...keys: string[]) {
  return value(payload, ...keys);
}

async function readError(response: Response) {
  const contentType = response.headers.get("Content-Type") ?? "";
  const payload: unknown = contentType.includes("json") ? await response.json() : await response.text();
  const detail = payload && typeof payload === "object" && "detail" in payload
    ? String((payload as Row).detail)
    : `Request failed (${response.status}).`;
  return new ApiError(detail, response.status, response.headers.get("X-Request-ID"), payload);
}

async function streamJob(
  jobId: string,
  signal: AbortSignal,
  onEvent: (name: string, payload: Row) => void,
) {
  const response = await fetch(`/api/backend/ai/jobs/${encodeURIComponent(jobId)}/stream/`, {
    headers: { Accept: "text/event-stream" },
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw await readError(response);
  const reader = response.body?.getReader();
  if (!reader) return false;

  const decoder = new TextDecoder();
  let buffer = "";
  let complete = false;
  try {
    while (!complete) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let name = "message";
        const data: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length) {
          onEvent(name, eventPayload(data.join("\n")));
          if (["job.complete", "job.failed", "job.failure", "provider.failed", "provider.failure"].includes(name)) complete = true;
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    if (complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return complete;
}

function sleep(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const timeout = window.setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, milliseconds);
    const cancel = () => {
      window.clearTimeout(timeout);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function timestamp(value?: string) {
  if (!value) return "Just now";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("en-NG", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function getSupportedMimeType() {
  if (typeof MediaRecorder === "undefined") return "";
  return ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"]
    .find((mime) => MediaRecorder.isTypeSupported(mime)) ?? "";
}

export default function AIAssistantPage({ session, onToast }: Props) {
  const canRead = !session.permissionError && session.permissions.includes("ai.conversation.read");
  const canCreate = !session.permissionError && session.permissions.includes("ai.conversation.create");
  const canGiveFeedback = !session.permissionError && (session.permissions.includes("ai.message.feedback") || session.permissions.includes("ai.feedback.create"));
  const canOpenSupport = !session.permissionError && session.permissions.includes("support_ticket.create");
  const canFindOfficers = !session.permissionError && session.permissions.includes("field_officer.read");
  const [languages, setLanguages] = useState<Language[]>([]);
  const [languageCode, setLanguageCode] = useState("");
  const [languageLoading, setLanguageLoading] = useState(true);
  const [languageError, setLanguageError] = useState("");
  const [consentAccepted, setConsentAccepted] = useState<boolean | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);
  const [consentSaving, setConsentSaving] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [online, setOnline] = useState(true);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [recordingBlob, setRecordingBlob] = useState<Blob | null>(null);
  const [recordingPreviewUrl, setRecordingPreviewUrl] = useState("");
  const [recordingError, setRecordingError] = useState("");
  const [offlineEntries, setOfflineEntries] = useState<OfflineEntry[]>([]);
  const [offlineStorageAvailable, setOfflineStorageAvailable] = useState<boolean | null>(null);
  const [sendingOfflineId, setSendingOfflineId] = useState("");
  const [refreshHistory, setRefreshHistory] = useState(0);
  const [transcriptReview, setTranscriptReview] = useState<{ messageId: string; value: string } | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recorderStreamRef = useRef<MediaStream | null>(null);
  const recorderChunksRef = useRef<Blob[]>([]);
  const recordingStartedRef = useRef(0);
  const streamControllerRef = useRef<AbortController | null>(null);
  const conversationLoadRef = useRef(0);
  const voiceIdempotencyKeyRef = useRef("");
  const voiceUploadRef = useRef<{ conversationId: string; assetId: string } | null>(null);
  const voicePendingMessagesRef = useRef<{ userMessageId: string; assistantMessageId: string } | null>(null);
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const selectedLanguage = languages.find((language) => language.code === languageCode);

  useEffect(() => {
    if (!recordingBlob) {
      setRecordingPreviewUrl("");
      return;
    }
    const url = URL.createObjectURL(recordingBlob);
    setRecordingPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [recordingBlob]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  useEffect(() => () => {
    streamControllerRef.current?.abort();
    recorderStreamRef.current?.getTracks().forEach((track) => track.stop());
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }, []);

  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setRecordingSeconds(Math.floor((Date.now() - recordingStartedRef.current) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [recording]);

  useEffect(() => {
    messageEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => { if (active) { setLanguageLoading(true); setLanguageError(""); } });
    apiRequest<unknown>("ai/languages/")
      .then((payload) => {
        if (!active) return;
        const entries = objectRows(payload).flatMap((row) => {
          const code = value(row, "code");
          const name = value(row, "native_name", "name", "english_name");
          if (!code || !name || String(row.status ?? "ENABLED").toUpperCase() === "DISABLED") return [];
          return [{
            code,
            native_name: name,
            english_name: value(row, "english_name") || undefined,
            status: value(row, "status") || undefined,
            features: Array.isArray(row.features) || row.features && typeof row.features === "object"
              ? row.features as Language["features"]
              : Array.isArray(row.enabled_features) ? row.enabled_features as string[] : undefined,
          }];
        });
        setLanguages(entries);
        apiRequest<{ language_code?: string | null }>("ai/languages/preference/")
          .then((preference) => {
            if (!active) return;
            const preferredCode = preference.language_code;
            setLanguageCode(
              preferredCode && entries.some((language) => language.code === preferredCode)
                ? preferredCode
                : entries[0]?.code ?? "",
            );
          })
          .catch((reason: unknown) => {
            if (!active) return;
            setLanguageCode((current) => entries.some((language) => language.code === current) ? current : entries[0]?.code ?? "");
            setLanguageError(`Could not load saved language preference: ${errorMessage(reason)}`);
          });
      })
      .catch((reason: unknown) => { if (active) setLanguageError(errorMessage(reason)); })
      .finally(() => { if (active) setLanguageLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    apiRequest<{ version?: string; consents?: Array<{ purpose: string; accepted: boolean }> }>("ai/consent/")
      .then((result) => {
        if (!active) return;
        const processingConsent = result.consents?.find((consent) => consent.purpose === "PROCESSING");
        setConsentAccepted(processingConsent?.accepted ?? false);
      })
      .catch((reason: unknown) => {
        if (active) {
          setConsentAccepted(false);
          setError(`Could not check AI processing consent: ${errorMessage(reason)}`);
        }
      });
    return () => { active = false; };
  }, []);

  async function updateProcessingConsent(accepted: boolean) {
    setConsentSaving(true);
    setError("");
    try {
      await apiRequest("ai/consent/", {
        method: "POST",
        body: { purpose: "PROCESSING", accepted },
      });
      setConsentAccepted(accepted);
      setConsentChecked(false);
      onToast(accepted ? "AI processing consent saved." : "AI processing consent withdrawn.");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setConsentSaving(false);
    }
  }

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    Promise.resolve().then(() => { if (active) { setHistoryLoading(true); setHistoryError(""); } });
    apiRequest<unknown>("ai/history/")
      .then((payload) => {
        if (!active) return;
        setConversations(objectRows(payload).flatMap((row) => {
          const id = value(row, "id", "conversation_id");
          if (!id) return [];
          const nestedLanguage = row.language && typeof row.language === "object" ? row.language as Row : {};
          return [{
            id,
            title: value(row, "title", "subject") || undefined,
            language_code: value(row, "language_code") || value(nestedLanguage, "code") || value(row, "language") || undefined,
            updated_at: value(row, "updated_at", "created_at") || undefined,
          }];
        }));
      })
      .catch((reason: unknown) => { if (active) setHistoryError(errorMessage(reason)); })
      .finally(() => { if (active) setHistoryLoading(false); });
    return () => { active = false; };
  }, [canRead, refreshHistory]);

  useEffect(() => {
    let active = true;
    setOfflineStorageAvailable(isEncryptedOfflineQueueAvailable());
    if (!isEncryptedOfflineQueueAvailable()) return () => { active = false; };
    readOfflineEntries()
      .then((entries) => {
        if (active) setOfflineEntries(entries.filter((entry) => entry.kind === "ai-text-question" && entry.payload.user_id === session.user.id));
      })
      .catch((reason: unknown) => { if (active) setError(`Could not read the encrypted offline queue: ${errorMessage(reason)}`); });
    return () => { active = false; };
  }, [offlineStorageAvailable, sendingOfflineId, session.user.id]);

  async function setPreferredLanguage(nextCode: string) {
    const previousCode = languageCode;
    setLanguageCode(nextCode);
    setNotice("");
    try {
      await apiRequest("ai/languages/preference/", { method: "PUT", body: { language_code: nextCode } });
      if (activeConversationId && conversations.find((conversation) => conversation.id === activeConversationId)?.language_code !== nextCode) {
        conversationLoadRef.current += 1;
        setActiveConversationId("");
        setMessages([]);
      }
    } catch (reason) {
      setLanguageCode(previousCode);
      setError(errorMessage(reason));
    }
  }

  async function createConversation(code = languageCode) {
    if (!code) throw new Error("Choose an enabled language before starting a conversation.");
    const result = await apiRequest<Row>("ai/conversations/", { method: "POST", body: { language_code: code } });
    const id = value(result, "id", "conversation_id");
    if (!id) throw new Error("The conversation service did not return a conversation ID.");
    setConversations((current) => [{ id, title: "New conversation", language_code: code, updated_at: new Date().toISOString() }, ...current.filter((item) => item.id !== id)]);
    setActiveConversationId(id);
    setMessages([]);
    setHistoryError("");
    return id;
  }

  function upsertMessage(message: Message) {
    setMessages((current) => {
      const existing = current.findIndex((item) => item.id === message.id);
      if (existing < 0) return [...current, message];
      return current.map((item, index) => index === existing ? { ...item, ...message } : item);
    });
  }

  function updateMessage(id: string, update: (message: Message) => Message) {
    setMessages((current) => current.map((message) => message.id === id ? update(message) : message));
  }

  async function loadAudio(messageId: string, assistantId: string) {
    try {
      const result = await apiRequest<Row>(`ai/messages/${encodeURIComponent(messageId)}/audio/`);
      const url = value(result, "audio_url", "url");
      if (!url) throw new Error("Audio is not ready yet.");
      updateMessage(assistantId, (message) => ({ ...message, audio_url: url, audio_error: undefined }));
    } catch (reason) {
      updateMessage(assistantId, (message) => ({ ...message, audio_error: errorMessage(reason) }));
    }
  }

  async function watchJob(jobId: string, userMessageId: string, assistantMessageId: string, messageId?: string, audioReady = false) {
    streamControllerRef.current?.abort();
    const controller = new AbortController();
    streamControllerRef.current = controller;
    let gotAnswer = false;
    let answer = "";
    let finalMessageId = messageId ?? "";
    let hasAudio = audioReady;
    const onEvent = (name: string, payload: Row) => {
      const normalized = name.replaceAll("_", ".").toLowerCase();
      if (normalized === "transcript.ready") {
        const transcript = eventText(payload, "transcript", "text");
        if (transcript) updateMessage(userMessageId, (message) => ({ ...message, content: transcript }));
      } else if (normalized === "answer.delta") {
        const delta = eventText(payload, "delta", "text", "content");
        if (delta) {
          gotAnswer = true;
          answer += delta;
          updateMessage(assistantMessageId, (message) => ({ ...message, content: answer }));
        }
      } else if (normalized === "answer.complete") {
        const completeAnswer = eventText(payload, "answer", "text", "content");
        if (completeAnswer) {
          gotAnswer = true;
          answer = completeAnswer;
          updateMessage(assistantMessageId, (message) => ({ ...message, content: completeAnswer, sources: Array.isArray(payload.sources) ? payload.sources as Row[] : message.sources }));
        }
      } else if (normalized === "audio.ready") {
        hasAudio = true;
        const audioUrl = eventText(payload, "audio_url", "url");
        const audioMessageId = eventText(payload, "message_id") || finalMessageId;
        if (audioUrl) updateMessage(assistantMessageId, (message) => ({ ...message, audio_url: audioUrl }));
        else if (audioMessageId) void loadAudio(audioMessageId, assistantMessageId);
      } else if (normalized === "audio.failed") {
        hasAudio = true;
        updateMessage(assistantMessageId, (message) => ({ ...message, audio_error: eventText(payload, "detail", "message") || "Spoken answer is unavailable." }));
      } else if (normalized === "job.complete") {
        const transcript = eventText(payload, "transcript");
        if (transcript) updateMessage(userMessageId, (message) => ({ ...message, content: transcript }));
        const completeAnswer = eventText(payload, "answer", "text", "content");
        if (completeAnswer && !gotAnswer) {
          gotAnswer = true;
          answer = completeAnswer;
          updateMessage(assistantMessageId, (message) => ({ ...message, content: completeAnswer }));
        }
        if (Array.isArray(payload.sources)) {
          updateMessage(assistantMessageId, (message) => ({ ...message, sources: payload.sources as Row[] }));
        }
        finalMessageId = eventText(payload, "message_id") || finalMessageId;
        const audioUrl = eventText(payload, "audio_url");
        if (audioUrl) {
          hasAudio = true;
          updateMessage(assistantMessageId, (message) => ({ ...message, audio_url: audioUrl }));
        }
        const state = eventText(payload, "status").toUpperCase();
        const userMessage = eventText(payload, "user_message");
        if (state === "AWAITING_TRANSCRIPT_REVIEW") {
          setNotice("Please review the transcript, correct it if needed, then use it as a new text question.");
          updateMessage(assistantMessageId, (message) => ({
            ...message,
            content: "Please review the transcript above. You can use it as a new text question after correcting any mistakes.",
          }));
        } else if (state === "ESCALATED") {
          setNotice(userMessage || "This question needs an agricultural reviewer. Please contact your field officer.");
          updateMessage(assistantMessageId, (message) => ({ ...message, content: userMessage || "This question needs an agricultural reviewer. Please contact your field officer." }));
        } else if (state === "FAILED") {
          setError(userMessage || "The assistant could not complete this request. Please try again or contact support.");
          updateMessage(assistantMessageId, (message) => ({ ...message, content: userMessage || "The assistant could not complete this request. Try again by text or contact support." }));
        }
        setProgress("");
      } else if (normalized === "job.failed" || normalized === "job.failure" || normalized === "provider.failed" || normalized === "provider.failure") {
        setError(eventText(payload, "detail", "message") || "The assistant could not complete this request. Please try again or contact support.");
        updateMessage(assistantMessageId, (message) => ({ ...message, content: "The assistant could not complete this request. Try again by text or contact support." }));
        setProgress("");
      } else if (normalized === "unsafe.escalation" || normalized === "answer.escalated") {
        setNotice(eventText(payload, "message", "detail") || "This question needs an agricultural reviewer. Please contact your field officer.");
      } else if (normalized === "fallback") {
        setNotice(eventText(payload, "message", "detail") || "The service could not verify this request in the selected language. Try text or contact a field officer.");
      } else if (normalized === "grounding.ready") {
        setProgress("Checking authorized farm and reviewed-source information…");
      } else if (normalized === "language.detected") {
        const detected = eventText(payload, "language_name", "language_code");
        if (detected) setProgress(`Language checked: ${detected}`);
      } else if (normalized === "job.accepted") {
        setProgress("Request accepted. Processing securely…");
      }
    };

    try {
      setProgress("Connecting to live updates…");
      const completed = await streamJob(jobId, controller.signal, onEvent);
      if (!completed && !controller.signal.aborted) {
        setProgress("Live updates paused. Checking request status…");
        let jobFinished = false;
        for (let attempt = 0; attempt < 30; attempt += 1) {
          await sleep(2000, controller.signal);
          const status = await apiRequest<Row>(`ai/jobs/${encodeURIComponent(jobId)}/`);
          const transcript = value(status, "transcript");
          if (transcript) updateMessage(userMessageId, (message) => ({ ...message, content: transcript }));
          const resultMessage = status.message && typeof status.message === "object" ? status.message as Row : {};
          const answerText = value(status, "answer", "content") || value(resultMessage, "answer", "content");
          const sources = Array.isArray(status.sources) ? status.sources : Array.isArray(resultMessage.sources) ? resultMessage.sources : null;
          if (sources) updateMessage(assistantMessageId, (message) => ({ ...message, sources: sources as Row[] }));
          if (answerText && !gotAnswer) {
            gotAnswer = true;
            answer = answerText;
            updateMessage(assistantMessageId, (message) => ({
              ...message,
              content: answerText,
              sources: Array.isArray(status.sources) ? status.sources as Row[] : Array.isArray(resultMessage.sources) ? resultMessage.sources as Row[] : message.sources,
            }));
          }
          const state = value(status, "status", "state").toUpperCase();
          if (["COMPLETE", "COMPLETED", "SUCCEEDED", "FAILED", "CANCELLED", "ESCALATED", "AWAITING_TRANSCRIPT_REVIEW"].includes(state)) {
            jobFinished = true;
            if (["FAILED", "CANCELLED"].includes(state)) {
              const userMessage = value(status, "user_message", "detail", "error") || "The assistant could not complete this request.";
              setError(userMessage);
              updateMessage(assistantMessageId, (message) => ({ ...message, content: userMessage }));
            }
            if (state === "ESCALATED") {
              const userMessage = value(status, "user_message", "detail", "message") || "This question needs an agricultural reviewer. Please contact your field officer.";
              setNotice(userMessage);
              updateMessage(assistantMessageId, (message) => ({ ...message, content: userMessage }));
            }
            if (state === "AWAITING_TRANSCRIPT_REVIEW") {
              setNotice("Please review the transcript, correct it if needed, then use it as a new text question.");
              updateMessage(assistantMessageId, (message) => ({ ...message, content: "Please review the transcript above. You can use it as a new text question after correcting any mistakes." }));
            }
            finalMessageId = value(status, "message_id") || value(resultMessage, "id") || finalMessageId;
            const audioUrl = value(status, "audio_url") || value(resultMessage, "audio_url");
            if (audioUrl) {
              hasAudio = true;
              updateMessage(assistantMessageId, (message) => ({ ...message, audio_url: audioUrl }));
            }
            setProgress("");
            break;
          }
          setProgress(value(status, "stage_label", "stage") || "Preparing a grounded answer…");
        }
        if (!jobFinished && !controller.signal.aborted) setError("This request is still processing. Reopen the conversation or check back shortly.");
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setProgress("Live updates paused. Checking request status…");
        try {
          let jobFinished = false;
          for (let attempt = 0; attempt < 30; attempt += 1) {
            await sleep(2000, controller.signal);
            const status = await apiRequest<Row>(`ai/jobs/${encodeURIComponent(jobId)}/`);
            const transcript = value(status, "transcript");
            if (transcript) updateMessage(userMessageId, (message) => ({ ...message, content: transcript }));
            const resultMessage = status.message && typeof status.message === "object" ? status.message as Row : {};
            const answerText = value(status, "answer", "content") || value(resultMessage, "answer", "content");
            const sources = Array.isArray(status.sources) ? status.sources : Array.isArray(resultMessage.sources) ? resultMessage.sources : null;
            if (sources) updateMessage(assistantMessageId, (message) => ({ ...message, sources: sources as Row[] }));
            if (answerText && !gotAnswer) {
              gotAnswer = true;
              updateMessage(assistantMessageId, (message) => ({ ...message, content: answerText, sources: Array.isArray(status.sources) ? status.sources as Row[] : Array.isArray(resultMessage.sources) ? resultMessage.sources as Row[] : message.sources }));
            }
            const state = value(status, "status", "state").toUpperCase();
            if (["COMPLETE", "COMPLETED", "SUCCEEDED", "FAILED", "CANCELLED", "ESCALATED", "AWAITING_TRANSCRIPT_REVIEW"].includes(state)) {
              jobFinished = true;
              if (["FAILED", "CANCELLED"].includes(state)) {
                const userMessage = value(status, "user_message", "detail", "error") || errorMessage(reason);
                setError(userMessage);
                updateMessage(assistantMessageId, (message) => ({ ...message, content: userMessage }));
              }
              if (state === "ESCALATED") {
                const userMessage = value(status, "user_message", "detail", "message") || "This question needs an agricultural reviewer. Please contact your field officer.";
                setNotice(userMessage);
                updateMessage(assistantMessageId, (message) => ({ ...message, content: userMessage }));
              }
              if (state === "AWAITING_TRANSCRIPT_REVIEW") {
                setNotice("Please review the transcript, correct it if needed, then use it as a new text question.");
                updateMessage(assistantMessageId, (message) => ({ ...message, content: "Please review the transcript above. You can use it as a new text question after correcting any mistakes." }));
              }
              finalMessageId = value(status, "message_id") || value(resultMessage, "id") || finalMessageId;
              const audioUrl = value(status, "audio_url") || value(resultMessage, "audio_url");
              if (audioUrl) {
                hasAudio = true;
                updateMessage(assistantMessageId, (message) => ({ ...message, audio_url: audioUrl }));
              }
              setProgress("");
              break;
            }
          }
          if (!jobFinished && !controller.signal.aborted) setError("This request is still processing. Reopen the conversation or check back shortly.");
        } catch (pollError) {
          if (!controller.signal.aborted) setError(`Could not reconnect to request status: ${errorMessage(pollError)}`);
        }
      }
    } finally {
      if (streamControllerRef.current === controller) streamControllerRef.current = null;
      if (!controller.signal.aborted) {
        setProgress("");
        setBusy(false);
        if (!hasAudio && finalMessageId && gotAnswer && supportsFeature(selectedLanguage, "voice_output")) {
          void loadAudio(finalMessageId, assistantMessageId);
        }
      }
    }
  }

  async function acceptResponse(result: JobResponse, userMessageId: string, temporaryAssistantId: string) {
    const responseMessage = result.message ?? {};
    const answer = result.answer ?? result.content ?? responseMessage.answer ?? responseMessage.content;
    const sources = result.sources ?? responseMessage.sources;
    const audioUrl = result.audio_url ?? responseMessage.audio_url;
    const jobId = result.job_id ?? result.job?.id;
    const messageId = result.message_id ?? responseMessage.id;
    if (answer && !jobId) {
      upsertMessage({
        id: temporaryAssistantId,
        server_id: messageId ? String(messageId) : undefined,
        role: "assistant",
        content: String(answer),
        sources: Array.isArray(sources) ? sources : [],
        audio_url: audioUrl,
      });
      setBusy(false);
      setProgress("");
      if (messageId && !audioUrl && supportsFeature(selectedLanguage, "voice_output")) {
        void loadAudio(String(messageId), temporaryAssistantId);
      }
      return;
    }
    if (!jobId) throw new Error("The assistant accepted the request without returning an answer or processing job ID.");
    const assistantId = temporaryAssistantId;
    upsertMessage({ id: assistantId, server_id: messageId ? String(messageId) : undefined, role: "assistant", content: "", sources: Array.isArray(sources) ? sources : [], audio_url: audioUrl });
    await watchJob(String(jobId), userMessageId, assistantId, messageId ? String(messageId) : undefined, Boolean(audioUrl));
    setRefreshHistory((value) => value + 1);
  }

  async function submitQuestion(text: string, deviceReference?: string) {
    if (!canCreate) throw new Error("Your account can view conversations but cannot send questions.");
    if (!languageCode) throw new Error("No enabled language is available. Contact an administrator.");
    if (consentAccepted !== true) throw new Error("Accept AI processing consent before sending a question.");
    setError("");
    setNotice("");
    setBusy(true);
    let conversationId = activeConversationId;
    let assistantMessageId = "";
    try {
      if (!conversationId) conversationId = await createConversation();
      const userMessageId = createUuid();
      assistantMessageId = createUuid();
      upsertMessage({ id: userMessageId, role: "user", content: text });
      upsertMessage({ id: assistantMessageId, role: "assistant", content: "" });
      setProgress("Sending your question…");
      const result = await apiRequest<JobResponse>(`ai/conversations/${encodeURIComponent(conversationId)}/messages/text/`, {
        method: "POST",
        body: { text, language_code: languageCode, ...(deviceReference ? { device_reference: deviceReference } : {}) },
        headers: { "Idempotency-Key": deviceReference ?? createUuid() },
      });
      await acceptResponse(result, userMessageId, assistantMessageId);
      setRefreshHistory((value) => value + 1);
    } catch (reason) {
      setBusy(false);
      setProgress("");
      setError(errorMessage(reason));
      if (assistantMessageId) setMessages((current) => current.filter((message) => message.id !== assistantMessageId));
      throw reason;
    }
  }

  async function sendText(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    if (consentAccepted !== true) {
      setError("Accept AI processing consent before sending or saving a question.");
      return;
    }
    if (!online) {
      try {
        if (!isEncryptedOfflineQueueAvailable()) throw new Error("Encrypted text queueing requires a secure HTTPS connection.");
        const entry: OfflineEntry = {
          device_reference: createUuid(),
          kind: "ai-text-question",
          created_at: new Date().toISOString(),
          payload: { text, language_code: languageCode, user_id: session.user.id },
        };
        await storeOfflineEntry(entry);
        setOfflineEntries((current) => [entry, ...current]);
        setDraft("");
        setError("");
        onToast("Question saved in the encrypted offline queue. It has not been sent.");
      } catch (reason) {
        setError(errorMessage(reason));
      }
      return;
    }
    try {
      await submitQuestion(text);
      setDraft("");
    } catch {
      // The visible error state is set by submitQuestion.
    }
  }

  async function sendOfflineQuestion(entry: OfflineEntry) {
    if (!online || entry.conflict || sendingOfflineId) return;
    if (consentAccepted !== true) {
      setError("Accept AI processing consent before sending a saved question.");
      return;
    }
    setSendingOfflineId(entry.device_reference);
    setBusy(true);
    setError("");
    let retryEntry = entry;
    try {
      const text = String(entry.payload.text ?? "").trim();
      const code = String(entry.payload.language_code ?? "");
      if (entry.payload.user_id !== session.user.id) throw new Error("This queued question belongs to a different signed-in account.");
      if (!text || !code) throw new Error("This queued question is incomplete and cannot be sent.");
      setLanguageCode(code);
      let conversationId = String(entry.payload.conversation_id ?? "");
      if (!conversationId) {
        conversationId = await createConversation(code);
        const updated = { ...entry, payload: { ...entry.payload, conversation_id: conversationId } };
        await storeOfflineEntry(updated);
        retryEntry = updated;
      } else {
        setActiveConversationId(conversationId);
        setHistoryLoading(true);
        try {
          const payload = await apiRequest<unknown>(`ai/conversations/${encodeURIComponent(conversationId)}/`);
          setMessages(messageRows(payload));
        } finally {
          setHistoryLoading(false);
        }
      }
      const userMessageId = createUuid();
      const assistantMessageId = createUuid();
      upsertMessage({ id: userMessageId, role: "user", content: text });
      upsertMessage({ id: assistantMessageId, role: "assistant", content: "" });
      setBusy(true);
      setProgress("Sending saved question…");
      const result = await apiRequest<JobResponse>(`ai/conversations/${encodeURIComponent(conversationId)}/messages/text/`, {
        method: "POST",
        body: { text, language_code: code, device_reference: entry.device_reference },
        headers: { "Idempotency-Key": entry.device_reference },
      });
      await removeOfflineEntry(entry.device_reference);
      setOfflineEntries((current) => current.filter((item) => item.device_reference !== entry.device_reference));
      await acceptResponse(result, userMessageId, assistantMessageId);
      setRefreshHistory((value) => value + 1);
      onToast("Saved question sent.");
    } catch (reason) {
      setBusy(false);
      setProgress("");
      if (reason instanceof ApiError && reason.status === 409) {
        const conflict = reason.payload && typeof reason.payload === "object" ? reason.payload : { detail: errorMessage(reason) };
        const updated = { ...retryEntry, conflict };
        await storeOfflineEntry(updated);
        setOfflineEntries((current) => current.map((item) => item.device_reference === entry.device_reference ? updated : item));
        setError("The server reported a conflict. The original encrypted question is retained and will not be resent.");
      } else {
        setError(errorMessage(reason));
      }
    } finally {
      setSendingOfflineId("");
    }
  }

  async function startRecording() {
    setRecordingError("");
    setRecordingBlob(null);
    voiceIdempotencyKeyRef.current = "";
    voiceUploadRef.current = null;
    voicePendingMessagesRef.current = null;
    if (consentAccepted !== true) {
      setRecordingError("Accept AI processing consent before recording a question.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setRecordingError("Voice recording is not supported in this browser. You can still ask by text.");
      return;
    }
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = getSupportedMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderStreamRef.current = stream;
      recorderChunksRef.current = [];
      recorderRef.current = recorder;
      recordingStartedRef.current = Date.now();
      setRecordingSeconds(0);
      recorder.ondataavailable = (event) => { if (event.data.size > 0) recorderChunksRef.current.push(event.data); };
      recorder.onstop = () => {
        const blob = new Blob(recorderChunksRef.current, { type: recorder.mimeType || "audio/webm" });
        setRecordingBlob(blob.size > 0 ? blob : null);
        recorderStreamRef.current?.getTracks().forEach((track) => track.stop());
        recorderStreamRef.current = null;
        setRecording(false);
      };
      recorder.onerror = () => {
        setRecordingError("Recording stopped unexpectedly. Try again or use text.");
        recorderStreamRef.current?.getTracks().forEach((track) => track.stop());
        recorderStreamRef.current = null;
        setRecording(false);
      };
      recorder.start();
      setRecording(true);
    } catch (reason) {
      stream?.getTracks().forEach((track) => track.stop());
      setRecordingError(errorMessage(reason) || "Microphone access was not granted. You can still ask by text.");
    }
  }

  function stopRecording() {
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }

  async function sendVoiceQuestion() {
    if (!recordingBlob || busy || !selectedLanguage) return;
    if (consentAccepted !== true) {
      setRecordingError("Accept AI processing consent before sending a recording.");
      return;
    }
    if (!supportsFeature(selectedLanguage, "voice_input")) {
      setRecordingError("Voice input is not enabled for this language. Use text or select another enabled language.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    setRecordingError("");
    setProgress("Preparing private audio upload…");
    const pendingMessages = voicePendingMessagesRef.current ?? {
      userMessageId: createUuid(),
      assistantMessageId: createUuid(),
    };
    voicePendingMessagesRef.current = pendingMessages;
    const { userMessageId, assistantMessageId } = pendingMessages;
    upsertMessage({ id: userMessageId, role: "user", voice: true, content: "Voice question — waiting for transcript…" });
    upsertMessage({ id: assistantMessageId, role: "assistant", content: "" });
    try {
      const retryUpload = voiceUploadRef.current;
      const conversationId = retryUpload?.conversationId || activeConversationId || await createConversation(languageCode);
      let assetId = retryUpload?.assetId;
      if (!assetId) {
        const checksum = await crypto.subtle.digest("SHA-256", await recordingBlob.arrayBuffer());
        const checksumHex = Array.from(new Uint8Array(checksum), (byte) => byte.toString(16).padStart(2, "0")).join("");
        const mimeType = recordingBlob.type.split(";")[0].toLowerCase();
        const extensions: Record<string, string> = {
          "audio/webm": "webm",
          "audio/ogg": "ogg",
          "audio/mp4": "m4a",
          "audio/mpeg": "mp3",
          "audio/wav": "wav",
          "audio/x-wav": "wav",
        };
        if (!extensions[mimeType]) {
          throw new Error(`This browser recorded an unsupported audio type (${mimeType || "unknown"}). Try another browser or use text.`);
        }
        const upload = await apiRequest<Row>(`ai/conversations/${encodeURIComponent(conversationId)}/audio/upload/`, {
          method: "POST",
          body: {
            file_name: `recording.${extensions[mimeType]}`,
            mime_type: mimeType,
            file_size: recordingBlob.size,
            checksum_sha256: checksumHex,
            duration_seconds: Math.max(1, recordingSeconds),
          },
        });
        const uploadUrl = value(upload, "upload_url", "presigned_url");
        assetId = value(upload, "audio_asset_id", "asset_id", "id");
        if (!uploadUrl || !assetId) throw new Error("The audio service did not return a signed upload URL and audio asset ID.");
        const parsedUrl = new URL(uploadUrl, window.location.href);
        if (parsedUrl.protocol !== "https:") throw new Error("The audio service returned a non-HTTPS upload URL.");
        setProgress("Uploading encrypted audio…");
        const uploadResponse = await fetch(parsedUrl, {
          method: "PUT",
          headers: {
            "Content-Type": mimeType,
            "x-amz-meta-sha256": checksumHex,
          },
          body: recordingBlob,
          credentials: "omit",
        });
        if (!uploadResponse.ok) throw await readError(uploadResponse);
        await apiRequest<Row>(`ai/conversations/${encodeURIComponent(conversationId)}/audio/${encodeURIComponent(assetId)}/confirm/`, {
          method: "POST",
          body: {},
        });
        voiceUploadRef.current = { conversationId, assetId };
      }
      setProgress("Submitting voice question…");
      const result = await apiRequest<JobResponse>(`ai/conversations/${encodeURIComponent(conversationId)}/messages/voice/`, {
        method: "POST",
        body: { audio_asset_id: assetId, language_code: languageCode },
        headers: { "Idempotency-Key": voiceIdempotencyKeyRef.current || (voiceIdempotencyKeyRef.current = createUuid()) },
      });
      await acceptResponse(result, userMessageId, assistantMessageId);
      voiceIdempotencyKeyRef.current = "";
      voiceUploadRef.current = null;
      voicePendingMessagesRef.current = null;
      setRecordingBlob(null);
      setRefreshHistory((value) => value + 1);
    } catch (reason) {
      setBusy(false);
      setProgress("");
      setError(errorMessage(reason));
      updateMessage(assistantMessageId, (message) => ({ ...message, content: "This voice request was not processed. Your recording is still available to retry or you can ask by text." }));
    }
  }

  async function selectConversation(conversation: Conversation) {
    if (busy) return;
    streamControllerRef.current?.abort();
    const requestId = ++conversationLoadRef.current;
    setError("");
    setNotice("");
    setProgress("");
    setActiveConversationId(conversation.id);
    if (conversation.language_code && languages.some((language) => language.code === conversation.language_code)) setLanguageCode(conversation.language_code);
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const payload = await apiRequest<unknown>(`ai/conversations/${encodeURIComponent(conversation.id)}/`);
      if (requestId === conversationLoadRef.current) setMessages(messageRows(payload));
    } catch (reason) {
      if (requestId === conversationLoadRef.current) setHistoryError(errorMessage(reason));
    } finally {
      if (requestId === conversationLoadRef.current) setHistoryLoading(false);
    }
  }

  async function submitFeedback(messageId: string, rating: "HELPFUL" | "NOT_HELPFUL") {
    try {
      const target = messages.find((message) => message.id === messageId);
      await apiRequest(`ai/messages/${encodeURIComponent(target?.server_id ?? messageId)}/feedback/`, { method: "POST", body: { rating } });
      updateMessage(messageId, (message) => ({ ...message, feedback: rating }));
      onToast("Feedback sent.");
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  const canRecord = Boolean(selectedLanguage && supportsFeature(selectedLanguage, "voice_input"));
  const showComposer = canCreate && Boolean(selectedLanguage);

  return (
    <div className="mx-auto max-w-[1260px]">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="eyebrow">De-Lainah / Agricultural guidance</div>
          <h1 className="mt-2 text-[27px] font-semibold tracking-[-0.02em] sm:text-[30px]">Voice assistant</h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[var(--muted)]">Ask about your farm by voice or text. Answers are checked against authorized farm information and reviewed agricultural sources.</p>
        </div>
        <div className={`status-pill ${online ? "status-good" : "status-wait"}`}><span className="mr-1.5 inline-flex align-middle">{online ? <Wifi size={12} /> : <WifiOff size={12} />}</span>{online ? "Connected" : "Offline"}</div>
      </div>

      {(error || notice || languageError || historyError) && (
        <div className="mb-4 space-y-2">
          {error && <div role="alert" className="flex gap-2 rounded-lg border border-[#efc9c0] bg-[#fff6f3] px-4 py-3 text-xs leading-5 text-[#964d3e]"><AlertTriangle size={15} className="mt-0.5 shrink-0" /><span>{error}</span><button className="ml-auto font-semibold underline" onClick={() => setError("")}>Dismiss</button></div>}
          {notice && <div role="status" className="flex gap-2 rounded-lg border border-[#edcf9e] bg-[#fff8e8] px-4 py-3 text-xs leading-5 text-[#7d5b20]"><AlertTriangle size={15} className="mt-0.5 shrink-0" /><span>{notice}</span><button className="ml-auto font-semibold underline" onClick={() => setNotice("")}>Dismiss</button></div>}
          {languageError && <div role="alert" className="rounded-lg border border-[#efc9c0] bg-[#fff6f3] px-4 py-3 text-xs leading-5 text-[#964d3e]">Language options could not be loaded: {languageError}</div>}
          {historyError && <div role="alert" className="rounded-lg border border-[#efc9c0] bg-[#fff6f3] px-4 py-3 text-xs leading-5 text-[#964d3e]">Conversation data could not be loaded: {historyError}</div>}
        </div>
      )}

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_310px]">
        <section className="surface-panel flex min-h-[650px] flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
            <div className="flex min-w-0 items-center gap-3">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#eaf4ec] text-[var(--leaf)]"><AudioLines size={19} /></div>
              <div className="min-w-0"><div className="text-sm font-semibold">Farm assistant</div><div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">{selectedLanguage ? `${selectedLanguage.native_name}${selectedLanguage.english_name ? ` · ${selectedLanguage.english_name}` : ""}` : "Select an enabled language"}</div></div>
            </div>
            {canCreate && <button className="secondary-button" disabled={!languageCode || busy || recording || Boolean(recordingBlob)} onClick={() => {
              setError("");
              setNotice("");
              void createConversation().catch((reason: unknown) => setError(errorMessage(reason)));
            }}><Plus size={14} /> New conversation</button>}
          </div>

          {canRead && <div className="flex gap-2 overflow-x-auto border-b border-[var(--line)] bg-[#fbfcfa] px-5 py-3">
            {historyLoading && conversations.length === 0 ? <span className="text-[10px] text-[var(--muted)]">Loading conversations…</span>
              : conversations.length === 0 ? <span className="text-[10px] text-[var(--muted)]">{historyError ? "History unavailable" : "Your conversations will appear here."}</span>
                : conversations.slice(0, 8).map((conversation) => <button key={conversation.id} disabled={busy || recording || Boolean(recordingBlob)} onClick={() => void selectConversation(conversation)} aria-current={activeConversationId === conversation.id ? "page" : undefined} className={`max-w-52 shrink-0 rounded-lg border px-3 py-2 text-left text-[10px] disabled:cursor-not-allowed disabled:opacity-50 ${activeConversationId === conversation.id ? "border-[#adcab4] bg-[#f0f7f1] text-[var(--forest)]" : "border-[var(--line)] bg-white text-[#63746a]"}`}><span className="block truncate font-semibold">{conversation.title || "Farm question"}</span><span className="mt-1 block truncate">{conversation.language_code || "Conversation"} · {timestamp(conversation.updated_at)}</span></button>)}
            {historyError && <button className="shrink-0 text-[10px] font-semibold text-[var(--leaf)] underline" onClick={() => setRefreshHistory((value) => value + 1)}>Retry history</button>}
          </div>}

          <div className="scrollbar-thin flex-1 space-y-4 overflow-y-auto bg-[#fbfcfa] px-4 py-5 sm:px-6">
            {historyLoading && activeConversationId && messages.length === 0
              ? <div className="grid min-h-56 place-items-center text-xs text-[var(--muted)]"><span className="flex items-center gap-2"><LoaderCircle size={15} className="animate-spin" />Loading conversation…</span></div>
              : messages.length === 0
                ? <div className="mx-auto grid min-h-[430px] max-w-md content-center justify-items-center text-center">
                  <div className="grid h-16 w-16 place-items-center rounded-[22px] bg-[#edf5ed] text-[var(--leaf)]"><Sparkles size={27} /></div>
                  <h2 className="mt-5 text-lg font-semibold">{selectedLanguage ? `Ask in ${selectedLanguage.native_name}` : "Choose a language to begin"}</h2>
                  <p className="mt-2 text-xs leading-6 text-[var(--muted)]">Ask about weather, crop seasons, or farm records. You can review the transcript once it is ready.</p>
                  <div className="mt-5 flex flex-wrap justify-center gap-2">{["What is the weather for my farm?", "Help me plan this crop season"].map((prompt) => <button key={prompt} disabled={!canCreate || !selectedLanguage} onClick={() => setDraft(prompt)} className="rounded-full border border-[var(--line)] bg-white px-3 py-2 text-[10px] text-[#617166] hover:border-[#b9cbbd] disabled:opacity-50">{prompt}</button>)}</div>
                </div>
                : messages.map((message) => <article key={message.id} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div className={`max-w-[88%] rounded-2xl px-4 py-3 sm:max-w-[78%] ${message.role === "user" ? "rounded-br-md bg-[var(--forest)] text-white" : "rounded-bl-md border border-[var(--line)] bg-white text-[var(--ink)] shadow-[0_1px_2px_rgba(19,49,34,0.03)]"}`}>
                    <div className={`mb-1.5 flex items-center gap-2 text-[9px] font-semibold uppercase tracking-[0.1em] ${message.role === "user" ? "text-white/60" : "text-[var(--leaf)]"}`}>{message.role === "user" ? "You" : "De-Lainah assistant"}{message.role === "assistant" && <ShieldCheck size={12} />}</div>
                    {message.role === "user" && transcriptReview?.messageId === message.id
                      ? <div><label className="sr-only" htmlFor={`transcript-${message.id}`}>Review voice transcript</label><textarea id={`transcript-${message.id}`} className="min-h-24 w-full rounded-lg border border-white/30 bg-white/10 p-2 text-xs leading-5 text-white placeholder:text-white/60" value={transcriptReview.value} onChange={(event) => setTranscriptReview({ messageId: message.id, value: event.target.value })} /><p className="mt-2 text-[9px] leading-4 text-white/65">Use a correction as a new text question; the original voice request is unchanged.</p><div className="mt-2 flex justify-end gap-2"><button className="rounded-md px-2 py-1 text-[10px] text-white/75 hover:bg-white/10" onClick={() => setTranscriptReview(null)}>Cancel</button><button className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[10px] font-semibold text-[var(--forest)]" onClick={() => { setDraft(transcriptReview.value); setTranscriptReview(null); }}><Check size={12} /> Use as new question</button></div></div>
                      : <p className="whitespace-pre-wrap text-xs leading-6">{message.content || (busy ? "Preparing a grounded answer…" : "No answer text was returned.")}</p>}
                    {message.role === "assistant" && message.sources && message.sources.length > 0 && <div className="mt-3 border-t border-[var(--line)] pt-2"><div className="mb-1 text-[9px] font-semibold uppercase tracking-wide text-[var(--muted)]">Sources</div>{message.sources.map((source, index) => {
                      const title = value(source, "title", "source_title", "name") || "Reviewed agricultural source";
                      const href = value(source, "url", "source_url");
                      return href && /^https?:\/\//i.test(href)
                        ? <a key={`${title}-${index}`} href={href} target="_blank" rel="noreferrer" className="block text-[10px] leading-5 text-[var(--leaf)] underline">{title}</a>
                        : <span key={`${title}-${index}`} className="block text-[10px] leading-5 text-[#617166]">{title}</span>;
                    })}</div>}
                    {message.role === "assistant" && (message.audio_url || message.audio_error) && <div className="mt-3 border-t border-[var(--line)] pt-3">{message.audio_url ? <div className="flex items-center gap-2"><Volume2 size={14} className="shrink-0 text-[var(--leaf)]" /><audio controls preload="none" src={message.audio_url} className="h-9 min-w-0 max-w-full" aria-label="Play spoken answer" /></div> : <p className="text-[10px] text-[var(--muted)]">Spoken answer unavailable: {message.audio_error}</p>}</div>}
                    {message.role === "user" && message.content.includes("waiting for transcript") && <div className="mt-2 text-[10px] text-white/65">{progress || "Your recording is being transcribed."}</div>}
                    {message.role === "user" && message.voice && canCreate && !message.content.includes("waiting for transcript") && <button className="mt-2 text-[10px] text-white/65 underline" onClick={() => setTranscriptReview({ messageId: message.id, value: message.content })}>Review transcript</button>}
                    {message.role === "assistant" && canGiveFeedback && message.content && <div className="mt-3 flex items-center gap-2 border-t border-[var(--line)] pt-2 text-[10px] text-[var(--muted)]"><span>Was this useful?</span><button disabled={Boolean(message.feedback) || !message.server_id} onClick={() => void submitFeedback(message.id, "HELPFUL")} aria-label="Mark answer helpful" className={`rounded p-1 hover:bg-[#edf5ed] ${message.feedback === "HELPFUL" ? "text-[var(--leaf)]" : ""}`}>Yes</button><button disabled={Boolean(message.feedback) || !message.server_id} onClick={() => void submitFeedback(message.id, "NOT_HELPFUL")} aria-label="Mark answer not helpful" className={`rounded p-1 hover:bg-[#fff2ed] ${message.feedback === "NOT_HELPFUL" ? "text-[var(--coral)]" : ""}`}>No</button></div>}
                  </div>
                </article>)}
            {busy && progress && <div role="status" className="flex items-center gap-2 pl-1 text-[10px] text-[var(--muted)]"><LoaderCircle size={13} className="animate-spin" />{progress}</div>}
            <div ref={messageEndRef} />
          </div>

          {offlineEntries.length > 0 && <div className="border-t border-[#edcf9e] bg-[#fffaf0] px-4 py-3 sm:px-6">
            <div className="flex items-center gap-2 text-[10px] font-semibold text-[#7d5b20]"><Clock3 size={13} /> Encrypted questions saved on this device</div>
            <div className="mt-2 space-y-2">{offlineEntries.map((entry) => {
              const queuedLanguage = languages.find((language) => language.code === String(entry.payload.language_code ?? ""));
              return <div key={entry.device_reference} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#efe2c5] bg-white px-3 py-2">
                <div className="min-w-0"><p className="truncate text-[10px] font-medium">{String(entry.payload.text ?? "Saved question")}</p><p className="mt-0.5 text-[9px] text-[var(--muted)]">{queuedLanguage?.native_name ?? String(entry.payload.language_code ?? "Language unavailable")} · {entry.conflict ? "Needs review" : entry.payload.conversation_id ? "Ready to retry" : "Not sent"}</p></div>
                <button disabled={!online || Boolean(entry.conflict) || Boolean(sendingOfflineId)} className="secondary-button min-h-8 px-2.5 text-[10px]" onClick={() => void sendOfflineQuestion(entry)}>{sendingOfflineId === entry.device_reference ? "Sending…" : entry.conflict ? "Conflict" : "Send now"}</button>
              </div>;
            })}</div>
            {offlineStorageAvailable === false && <p role="alert" className="mt-2 text-[10px] text-[#964d3e]">Encrypted offline queue requires a secure HTTPS connection.</p>}
          </div>}

          {recordingBlob && <div className="border-t border-[var(--line)] bg-white px-4 py-3 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-2 text-xs font-semibold"><Mic size={14} className="text-[var(--leaf)]" /> Recording ready <span className="text-[10px] font-normal text-[var(--muted)]">{Math.floor(recordingSeconds / 60)}:{String(recordingSeconds % 60).padStart(2, "0")} · {(recordingBlob.size / 1024).toFixed(0)} KB</span></div><div className="flex gap-2"><button className="secondary-button min-h-8" disabled={busy} onClick={() => setRecordingBlob(null)}><RotateCcw size={13} /> Record again</button><button className="primary-button min-h-8" disabled={busy || !selectedLanguage || consentAccepted !== true} onClick={() => void sendVoiceQuestion()}>{busy ? "Sending…" : "Review & send"}</button></div></div>            {recordingPreviewUrl && <audio controls src={recordingPreviewUrl} className="mt-3 h-9 max-w-full" aria-label="Review recording before sending" />}<p className="mt-2 text-[10px] text-[var(--muted)]">Your recording is not queued offline. Review it before upload.</p>
          </div>}

          {showComposer ? <form onSubmit={(event) => void sendText(event)} className="border-t border-[var(--line)] bg-white p-4 sm:px-6 sm:py-4">
            {recordingError && <div role="alert" className="mb-3 flex items-start gap-2 rounded-lg border border-[#efc9c0] bg-[#fff6f3] px-3 py-2 text-[10px] leading-5 text-[#964d3e]"><MicOff size={13} className="mt-0.5 shrink-0" />{recordingError}</div>}
            <div className="flex items-end gap-2">
              {canRecord && <button type="button" aria-label={recording ? "Stop recording" : "Start voice recording"} title={recording ? "Stop recording" : "Start voice recording"} disabled={busy || !activeConversationId && !languageCode || Boolean(recordingBlob)} onClick={() => recording ? stopRecording() : void startRecording()} className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl border ${recording ? "border-[#e8b3a7] bg-[#fff1ed] text-[#a34e3d]" : "border-[var(--line)] bg-white text-[var(--forest)] hover:bg-[#f5f8f4]"}`}>{recording ? <Square size={16} fill="currentColor" /> : <Mic size={18} />}</button>}
              <label className="min-w-0 flex-1"><span className="sr-only">Ask an agriculture question</span><textarea rows={2} value={draft} onChange={(event) => setDraft(event.target.value)} disabled={busy || recording} placeholder={recording ? `Recording ${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, "0")}…` : `Ask in ${selectedLanguage?.native_name ?? "your language"} or type your question…`} className="max-h-36 min-h-11 w-full resize-y rounded-xl border border-[var(--line)] bg-[#fbfcfa] px-3 py-3 text-xs leading-5 outline-none placeholder:text-[#9aa69d] focus:border-[#9aba9f] disabled:opacity-60" onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} /></label>
              <button type="submit" aria-label="Send question" disabled={!draft.trim() || busy || recording || consentAccepted !== true} className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-[var(--forest)] text-white hover:bg-[#20523a] disabled:cursor-not-allowed disabled:opacity-40">{busy ? <LoaderCircle size={17} className="animate-spin" /> : online ? <Send size={16} /> : <Clock3 size={16} />}</button>
            </div>
            <p className="mt-2 px-1 text-[9px] leading-4 text-[var(--muted)]">{recording ? "Tap stop when you are finished." : online ? "Voice is the primary way to ask. Text remains available as a fallback." : "Submitting text saves an encrypted local draft; nothing is sent until you choose Send now."}</p>
          </form> : <div className="border-t border-[var(--line)] bg-[#fbfcfa] px-5 py-4 text-xs text-[var(--muted)]">{canRead ? "You can review conversations. Ask an administrator for ai.conversation.create to send questions." : languageLoading ? "Loading enabled languages…" : "No enabled language is available for this account."}</div>}
        </section>

        <aside className="space-y-4">
          <section className="surface-panel p-5">
            <div className="eyebrow">Language</div>
            <label className="field-label mt-3">Use an enabled language
              <select className="field-control" value={languageCode} disabled={languageLoading || !canCreate || busy || recording || Boolean(recordingBlob) || languages.length === 0} onChange={(event) => void setPreferredLanguage(event.target.value)}>
                {languages.length === 0 && <option value="">{languageLoading ? "Loading languages…" : "No language enabled"}</option>}
                {languages.map((language) => <option key={language.code} value={language.code}>{language.native_name}{language.english_name ? ` · ${language.english_name}` : ""}</option>)}
              </select>
            </label>
            {selectedLanguage && <p className="mt-2 text-[10px] leading-5 text-[var(--muted)]">Language readiness is managed by your organization. Only enabled options from the service are shown.</p>}
            {languageError && <button className="mt-3 text-[10px] font-semibold text-[var(--leaf)] underline" onClick={() => window.location.reload()}>Reload language options</button>}
          </section>

          <section className="surface-panel p-5">
            <div className="flex items-center gap-2"><ShieldCheck size={16} className="text-[var(--leaf)]" /><h2 className="text-sm font-semibold">AI processing consent</h2></div>
            <p className="mt-2 text-[11px] leading-5 text-[var(--muted)]">Your question or recording and authorized farm context may be processed by the configured AI providers to prepare an answer. This consent does not permit model training or research use.</p>
            {consentAccepted === null
              ? <p role="status" className="mt-3 text-[10px] text-[var(--muted)]">Checking your consent status…</p>
              : consentAccepted
                ? <div className="mt-3">
                  <p role="status" className="text-[10px] font-medium text-[var(--leaf)]">Processing consent is active.</p>
                  <button disabled={consentSaving} className="mt-2 text-[10px] font-semibold text-[#964d3e] underline disabled:opacity-50" onClick={() => void updateProcessingConsent(false)}>
                    {consentSaving ? "Saving…" : "Withdraw consent"}
                  </button>
                </div>
                : <div className="mt-3">
                  <label className="flex items-start gap-2 text-[10px] leading-5 text-[#627269]">
                    <input type="checkbox" className="mt-1 accent-[var(--leaf)]" checked={consentChecked} onChange={(event) => setConsentChecked(event.target.checked)} />
                    <span>I agree to processing for this service. I can withdraw consent here; already completed processing cannot be undone.</span>
                  </label>
                  <button disabled={!consentChecked || consentSaving} className="primary-button mt-3 min-h-8 px-3 text-[10px] disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void updateProcessingConsent(true)}>
                    {consentSaving ? "Saving…" : "Save consent"}
                  </button>
                </div>}
          </section>

          <section className="surface-panel p-5">
            <div className="flex items-center gap-2"><ShieldCheck size={16} className="text-[var(--leaf)]" /><h2 className="text-sm font-semibold">Grounded answers</h2></div>
            <p className="mt-2 text-[11px] leading-5 text-[var(--muted)]">The assistant may use farm details, weather, and reviewed agricultural sources that your account can access. It should say when information is missing.</p>
            <div className="mt-4 space-y-2 border-t border-[var(--line)] pt-3 text-[10px] leading-5 text-[#627269]"><div className="flex gap-2"><Check size={12} className="mt-1 shrink-0 text-[var(--leaf)]" />No voice-initiated payments or account changes</div><div className="flex gap-2"><Check size={12} className="mt-1 shrink-0 text-[var(--leaf)]" />High-risk or uncertain advice can be escalated</div><div className="flex gap-2"><Check size={12} className="mt-1 shrink-0 text-[var(--leaf)]" />Review your transcript before submitting voice</div></div>
          </section>

          <section className="rounded-xl bg-[var(--forest)] p-5 text-white">
            <div className="flex items-center gap-2"><Headphones size={17} className="text-[var(--lime)]" /><h2 className="text-sm font-semibold">Prefer a person?</h2></div>
            <p className="mt-2 text-[11px] leading-5 text-white/65">Contact your field officer or open a support request when an answer is uncertain or you need help.</p>
            <div className="mt-4 flex flex-wrap gap-2">{canOpenSupport && <Link href="/support" className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-white px-3 text-[10px] font-semibold text-[var(--forest)]">Open support <Send size={12} /></Link>}{canFindOfficers && <Link href="/field-officers" className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-white/20 px-3 text-[10px] font-semibold text-white/85 hover:bg-white/10">Field officers</Link>}{!canOpenSupport && !canFindOfficers && <p className="text-[10px] leading-5 text-white/65">Contact your organization’s support team or assigned field officer.</p>}</div>
          </section>

          {recording && <div role="status" className="flex items-center justify-between rounded-xl border border-[#efc9c0] bg-[#fff6f3] px-4 py-3 text-xs text-[#964d3e]"><span className="flex items-center gap-2"><span className="h-2 w-2 animate-pulse rounded-full bg-[#c7614b]" />Recording · {Math.floor(recordingSeconds / 60)}:{String(recordingSeconds % 60).padStart(2, "0")}</span><button className="font-semibold underline" onClick={stopRecording}>Stop</button></div>}
          {languageLoading && <div role="status" className="flex items-center gap-2 px-1 text-[10px] text-[var(--muted)]"><LoaderCircle size={12} className="animate-spin" />Checking enabled languages…</div>}
        </aside>
      </div>
    </div>
  );
}
