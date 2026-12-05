"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Camera, Download, FileText, Hash, ImageIcon, Loader2, MessageCircle, Mic, Paperclip, Send, Store, Trash2, Users, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { getJson, postJson } from "@/lib/http-client";
import { MemberBlockedScreen, NotificationBell } from "@/components/team-bar";
import { signOut } from "@/lib/auth-client";
import {
  MAX_UPLOAD_BYTES,
  MAX_VOICE_SECONDS,
  compressPhoto,
  dataUrlBytes,
  fileToDataUrl,
  formatBytes,
  formatDuration,
  startVoiceRecording,
  type VoiceRecording,
} from "@/lib/chat-media";

/**
 * 0023 — TEAM CHAT. Channels: whole team, one per branch (people of that
 * branch), private conversations between two members. New messages arrive
 * by polling (every 4 s in the open conversation, 15 s for the list) and as
 * a push notification on phones when the app is closed.
 */

interface Channel {
  id: string;
  kind: "team" | "branch" | "dm";
  name: string;
  unread: number;
  lastAt: string | null;
  lastMessage: string | null;
}
interface Attachment {
  id: string;
  kind: "image" | "audio" | "file";
  mime: string;
  fileName: string;
  sizeBytes: number;
  durationSec: number | null;
}
interface Message {
  id: string;
  senderUserId: string;
  senderName: string;
  body: string;
  createdAt: string;
  attachment?: Attachment | null;
}
/** A photo / document chosen but not sent yet (shown above the input). */
interface Pending {
  kind: "image" | "file";
  name: string;
  dataUrl: string;
  size: number;
}

const DOC_ACCEPT = ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,audio/*";

/** Photo, voice note or document inside a message bubble. */
function AttachmentView({ a, mine }: { a: Attachment; mine: boolean }) {
  const url = `/api/chat/attachments/${a.id}`;
  if (a.kind === "image") {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className="mb-1 block">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="Photo envoyée" loading="lazy" className="max-h-72 w-full max-w-64 rounded-control bg-black/5 object-cover" />
      </a>
    );
  }
  if (a.kind === "audio") {
    return (
      <div className="mb-1 space-y-1">
        <audio controls preload="metadata" src={url} className="h-10 w-60 max-w-full" />
        <p className={`flex items-center gap-1 text-[0.7rem] ${mine ? "text-white/80" : "text-muted-foreground"}`}>
          <Mic className="size-3" aria-hidden /> Message vocal{a.durationSec !== null ? ` · ${formatDuration(a.durationSec)}` : ""}
        </p>
      </div>
    );
  }
  return (
    <a
      href={url}
      download={a.fileName}
      className={`mb-1 flex items-center gap-2 rounded-control border px-2.5 py-2 ${mine ? "border-white/30 bg-white/10" : "border-border bg-surface"}`}
    >
      <FileText className="size-6 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold">{a.fileName}</span>
        <span className={`block text-[0.7rem] ${mine ? "text-white/80" : "text-muted-foreground"}`}>{formatBytes(a.sizeBytes)} · Toucher pour télécharger</span>
      </span>
      <Download className="size-4 shrink-0" aria-hidden />
    </a>
  );
}
interface Me {
  authenticated: boolean;
  role?: string | null;
  memberStatus?: "active" | "suspended" | "removed";
  organization: { name: string; brandName?: string | null } | null;
}

function time(iso: string) {
  const d = new Date(iso);
  return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}
function day(iso: string) {
  return new Date(iso).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
}

function ChannelIcon({ kind }: { kind: Channel["kind"] }) {
  if (kind === "team") return <Users className="size-4" aria-hidden />;
  if (kind === "branch") return <Store className="size-4" aria-hidden />;
  return <Hash className="size-4" aria-hidden />;
}

function ChatInner() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const active = params.get("c");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [meId, setMeId] = useState<string>("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [recording, setRecording] = useState<VoiceRecording | null>(null);
  const [recSeconds, setRecSeconds] = useState(0);
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const docInput = useRef<HTMLInputElement>(null);
  const lastAt = useRef<string | null>(null);

  const me = useQuery({ queryKey: ["me"], queryFn: () => getJson<Me>("/api/me") });
  const channels = useQuery({
    queryKey: ["chat-channels"],
    queryFn: () => getJson<{ channels: Channel[]; unread: number }>("/api/chat"),
    refetchInterval: 15_000,
    enabled: me.data?.memberStatus === "active" || (!!me.data?.organization && !me.data?.memberStatus),
  });
  const current = useMemo(() => channels.data?.channels.find((c) => c.id === active) ?? null, [channels.data, active]);

  // Load the conversation, then poll for new messages every 4 s.
  useEffect(() => {
    if (!active) return;
    let alive = true;
    lastAt.current = null;
    const load = async () => {
      try {
        const qs = new URLSearchParams({ channel: active });
        if (lastAt.current) qs.set("after", lastAt.current);
        const res = await getJson<{ items: Message[]; me: string }>(`/api/chat/messages?${qs}`);
        if (!alive) return;
        setMeId(res.me);
        if (res.items.length > 0) {
          lastAt.current = res.items[res.items.length - 1]!.createdAt;
          setMessages((prev) => {
            const base = qs.has("after") ? prev : [];
            const ids = new Set(base.map((m) => m.id));
            return [...base, ...res.items.filter((m) => !ids.has(m.id))];
          });
          await postJson("/api/chat/read", { channel: active }).catch(() => undefined);
          void qc.invalidateQueries({ queryKey: ["chat-unread"] });
        } else if (!qs.has("after")) {
          setMessages([]);
        }
        setError(undefined);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "Discussion indisponible");
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [active, qc]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  async function post(payload: { body: string; attachment?: { name: string; dataUrl: string; durationSec?: number } }) {
    if (!active) return false;
    setSending(true);
    try {
      const res = await postJson<{ id: string; createdAt: string; attachment: Attachment | null }>("/api/chat/messages", { channel: active, ...payload });
      setMessages((prev) =>
        prev.some((m) => m.id === res.id)
          ? prev
          : [...prev, { id: res.id, senderUserId: meId, senderName: "Moi", body: payload.body, createdAt: res.createdAt, attachment: res.attachment }],
      );
      lastAt.current = res.createdAt;
      void qc.invalidateQueries({ queryKey: ["chat-channels"] });
      setError(undefined);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Message non envoyé");
      return false;
    } finally {
      setSending(false);
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    const body = draft.trim();
    if (!active || sending) return;
    if (pending) {
      const ok = await post({ body, attachment: { name: pending.name, dataUrl: pending.dataUrl } });
      if (ok) {
        setPending(null);
        setDraft("");
      }
      return;
    }
    if (!body) return;
    if (await post({ body })) setDraft("");
  }

  async function pickFile(file: File | undefined, kind: "image" | "file") {
    setMenuOpen(false);
    if (!file) return;
    setPreparing(true);
    try {
      const isPhoto = kind === "image" || /^image\/(jpeg|png|webp|heic|heif)/.test(file.type);
      const dataUrl = isPhoto ? await compressPhoto(file) : await fileToDataUrl(file);
      const size = dataUrlBytes(dataUrl);
      if (size > MAX_UPLOAD_BYTES) throw new Error(`Fichier trop lourd (${formatBytes(size)}). Maximum ${formatBytes(MAX_UPLOAD_BYTES)}.`);
      setPending({ kind: isPhoto ? "image" : "file", name: file.name || (isPhoto ? "photo.jpg" : "fichier"), dataUrl, size });
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Fichier illisible");
    } finally {
      setPreparing(false);
    }
  }

  async function startRecording() {
    setError(undefined);
    try {
      const r = await startVoiceRecording();
      setRecSeconds(0);
      setRecording(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Micro indisponible");
    }
  }

  async function stopAndSendRecording() {
    const r = recording;
    if (!r) return;
    setRecording(null);
    try {
      const v = await r.stop();
      if (v.durationSec < 1) {
        setError("Message trop court : maintenez l’enregistrement au moins 1 seconde.");
        return;
      }
      await post({ body: "", attachment: { name: v.name, dataUrl: v.dataUrl, durationSec: v.durationSec } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Enregistrement impossible");
    }
  }

  function cancelRecording() {
    recording?.cancel();
    setRecording(null);
  }

  // Recording timer + automatic stop at the maximum length.
  useEffect(() => {
    if (!recording) return;
    const t = window.setInterval(() => {
      const sec = Math.floor((Date.now() - recording.startedAt) / 1000);
      setRecSeconds(sec);
      if (sec >= MAX_VOICE_SECONDS) void stopAndSendRecording();
    }, 250);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording]);

  // Leaving the conversation never keeps the micro open or a half-chosen file.
  const recRef = useRef<VoiceRecording | null>(null);
  useEffect(() => {
    recRef.current = recording;
  }, [recording]);
  useEffect(() => () => recRef.current?.cancel(), [active]);
  const [shownFor, setShownFor] = useState(active);
  if (shownFor !== active) {
    setShownFor(active);
    setPending(null);
    setMenuOpen(false);
    setRecording(null);
  }

  if (me.data && !me.data.authenticated) {
    router.replace("/auth");
    return null;
  }
  if (me.data?.memberStatus && me.data.memberStatus !== "active") {
    return <MemberBlockedScreen status={me.data.memberStatus} onSignOut={() => void signOut().then(() => router.replace("/auth"))} />;
  }

  const backHref = (me.data?.role ?? "").match(/seller|cashier/) ? "/vendeur" : "/admin";

  return (
    <div className="flex h-dvh flex-col bg-surface">
      <header className="flex items-center justify-between gap-3 border-b border-border bg-background px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Link href={backHref} className="flex size-9 items-center justify-center rounded-control hover:bg-surface" aria-label="Retour au tableau de bord">
            <ArrowLeft className="size-4.5" aria-hidden />
          </Link>
          <MessageCircle className="size-5 text-primary" aria-hidden />
          <div className="min-w-0">
            <h1 className="truncate text-base font-extrabold tracking-tight">Chat d’équipe</h1>
            <p className="truncate text-xs text-muted-foreground">{me.data?.organization?.brandName || me.data?.organization?.name || ""}</p>
          </div>
        </div>
        <NotificationBell compact />
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Channel list (hidden on mobile when a conversation is open) */}
        <aside className={`w-full shrink-0 overflow-y-auto border-r border-border bg-background md:w-72 ${active ? "hidden md:block" : "block"}`}>
          {channels.isLoading && <p className="p-4 text-sm text-muted-foreground">Chargement…</p>}
          {channels.isError && <p className="p-4 text-sm text-muted-foreground">Chat indisponible : {(channels.error as Error).message}</p>}
          <ul className="divide-y divide-border">
            {(channels.data?.channels ?? []).map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => router.replace(`/chat?c=${encodeURIComponent(c.id)}`)}
                  className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface ${c.id === active ? "bg-primary-soft" : ""}`}
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-faint text-primary">
                    <ChannelIcon kind={c.kind} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-sm ${c.unread ? "font-extrabold" : "font-semibold"}`}>{c.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {c.lastMessage ?? (c.kind === "dm" ? "Conversation privée" : c.kind === "branch" ? "Succursale" : "Tous les membres")}
                    </span>
                  </span>
                  {c.unread > 0 && (
                    <span className="flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[0.65rem] font-extrabold leading-5 text-white">{c.unread}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {/* Conversation */}
        <section className={`min-w-0 flex-1 flex-col ${active ? "flex" : "hidden md:flex"}`}>
          {!active ? (
            <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
              Choisissez une discussion à gauche.
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b border-border bg-background px-4 py-2.5">
                <button type="button" className="md:hidden" onClick={() => router.replace("/chat")} aria-label="Retour aux discussions">
                  <ArrowLeft className="size-4.5" aria-hidden />
                </button>
                {current && <ChannelIcon kind={current.kind} />}
                <p className="truncate text-sm font-bold">{current?.name ?? "Discussion"}</p>
              </div>
              <div className="flex-1 space-y-2 overflow-y-auto p-4" data-testid="chat-messages">
                {messages.length === 0 && !error && (
                  <p className="pt-10 text-center text-sm text-muted-foreground">Aucun message. Écrivez le premier !</p>
                )}
                {messages.map((m, i) => {
                  const mine = m.senderUserId === meId;
                  const newDay = i === 0 || day(messages[i - 1]!.createdAt) !== day(m.createdAt);
                  return (
                    <div key={m.id}>
                      {newDay && <p className="my-3 text-center text-[0.65rem] font-semibold uppercase tracking-wide text-muted-foreground">{day(m.createdAt)}</p>}
                      <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                        <div className={`max-w-[80%] rounded-card px-3 py-2 shadow-card ${mine ? "bg-primary text-white" : "bg-surface-raised"}`}>
                          {!mine && <p className="text-[0.7rem] font-bold text-primary">{m.senderName}</p>}
                          {m.attachment && <AttachmentView a={m.attachment} mine={mine} />}
                          {m.body && <p className="whitespace-pre-wrap break-words text-sm">{m.body}</p>}
                          <p className={`mt-0.5 text-right text-[0.6rem] ${mine ? "text-white/75" : "text-muted-foreground"}`}>{time(m.createdAt)}</p>
                        </div>
                      </div>
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>
              {error && <p className="border-t border-border bg-warning-soft px-4 py-2 text-xs text-warning">{error}</p>}
              <input ref={cameraInput} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], "image"); e.target.value = ""; }} />
              <input ref={galleryInput} type="file" accept="image/*" className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], "image"); e.target.value = ""; }} />
              <input ref={docInput} type="file" accept={DOC_ACCEPT} className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], "file"); e.target.value = ""; }} />

              {menuOpen && !recording && (
                <div className="animate-pop-in grid grid-cols-3 gap-2 border-t border-border bg-background p-3" role="menu" aria-label="Joindre">
                  <button type="button" role="menuitem" onClick={() => cameraInput.current?.click()} className="flex flex-col items-center gap-1 rounded-card border border-border bg-surface-raised px-2 py-3 text-xs font-semibold active:scale-[0.97]">
                    <Camera className="size-6 text-primary" aria-hidden /> Prendre une photo
                  </button>
                  <button type="button" role="menuitem" onClick={() => galleryInput.current?.click()} className="flex flex-col items-center gap-1 rounded-card border border-border bg-surface-raised px-2 py-3 text-xs font-semibold active:scale-[0.97]">
                    <ImageIcon className="size-6 text-primary" aria-hidden /> Galerie
                  </button>
                  <button type="button" role="menuitem" onClick={() => docInput.current?.click()} className="flex flex-col items-center gap-1 rounded-card border border-border bg-surface-raised px-2 py-3 text-xs font-semibold active:scale-[0.97]">
                    <FileText className="size-6 text-primary" aria-hidden /> Document / audio
                  </button>
                </div>
              )}

              {pending && (
                <div className="flex items-center gap-3 border-t border-border bg-primary-faint px-3 py-2" data-testid="chat-pending">
                  {pending.kind === "image" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={pending.dataUrl} alt="Aperçu" className="size-14 rounded-control object-cover" />
                  ) : (
                    <FileText className="size-8 text-primary" aria-hidden />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{pending.kind === "image" ? "Photo prête" : pending.name}</p>
                    <p className="text-xs text-muted-foreground">{formatBytes(pending.size)} · ajoutez un texte si vous voulez, puis ➤</p>
                  </div>
                  <button type="button" onClick={() => setPending(null)} className="flex size-9 items-center justify-center rounded-control hover:bg-surface" aria-label="Retirer la pièce jointe">
                    <X className="size-4.5" aria-hidden />
                  </button>
                </div>
              )}

              {recording ? (
                <div className="flex items-center gap-2 border-t border-border bg-background p-3" data-testid="chat-recording">
                  <button type="button" onClick={cancelRecording} className="flex size-11 items-center justify-center rounded-control border border-border text-danger" aria-label="Annuler l’enregistrement">
                    <Trash2 className="size-4.5" aria-hidden />
                  </button>
                  <div className="flex h-11 flex-1 items-center gap-2 rounded-control bg-danger-soft px-3 text-sm font-semibold">
                    <span className="size-2.5 animate-pulse rounded-full bg-danger" aria-hidden />
                    Enregistrement… {formatDuration(recSeconds)}
                    <span className="ml-auto text-xs font-normal text-muted-foreground">max {formatDuration(MAX_VOICE_SECONDS)}</span>
                  </div>
                  <button type="button" onClick={() => void stopAndSendRecording()} className="flex size-11 items-center justify-center rounded-control bg-primary text-white" aria-label="Envoyer le message vocal">
                    <Send className="size-4.5" aria-hidden />
                  </button>
                </div>
              ) : (
                <form onSubmit={send} className="flex items-end gap-2 border-t border-border bg-background p-3">
                  <button
                    type="button"
                    onClick={() => setMenuOpen((v) => !v)}
                    disabled={sending || preparing}
                    className={`flex size-11 shrink-0 items-center justify-center rounded-control border border-border disabled:opacity-50 ${menuOpen ? "bg-primary-soft text-primary" : ""}`}
                    aria-label="Joindre une photo ou un fichier"
                    aria-expanded={menuOpen}
                  >
                    {preparing ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Paperclip className="size-4.5" aria-hidden />}
                  </button>
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void send(e as unknown as FormEvent);
                      }
                    }}
                    rows={1}
                    maxLength={2000}
                    placeholder={pending ? "Ajouter un texte (facultatif)…" : "Écrire un message…"}
                    aria-label="Message"
                    className="max-h-32 min-h-11 flex-1 resize-none rounded-control border border-border bg-surface-raised px-3 py-2.5 text-sm outline-none focus:border-primary"
                  />
                  {draft.trim() || pending ? (
                    <button
                      type="submit"
                      disabled={sending}
                      className="flex size-11 items-center justify-center rounded-control bg-primary text-white disabled:opacity-50"
                      aria-label="Envoyer"
                    >
                      {sending ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Send className="size-4.5" aria-hidden />}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void startRecording()}
                      disabled={sending}
                      className="flex size-11 items-center justify-center rounded-control bg-primary text-white disabled:opacity-50"
                      aria-label="Enregistrer un message vocal"
                    >
                      {sending ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Mic className="size-4.5" aria-hidden />}
                    </button>
                  )}
                </form>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export default function ChatPage() {
  return (
    <Suspense fallback={null}>
      <ChatInner />
    </Suspense>
  );
}
