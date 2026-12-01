import type {
  Action,
  DocumentInfo,
  DocumentPage,
  Meeting,
  TranscriptEntry,
} from "../shared/domain.ts";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let selected = "";
let lastState = "";
let polling = false;
let lastDocuments = "";
const notice = (message: string) => {
  el("notice").textContent = message;
};

async function api<T>(
  path: string,
  body?: unknown,
  options: { method?: string; file?: File } = {},
): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? (body === undefined && !options.file ? "GET" : "POST"),
    headers: {
      "Content-Type": options.file ? "application/octet-stream" : "application/json",
      ...(options.file ? { "X-Filename": encodeURIComponent(options.file.name) } : {}),
    },
    body: options.file ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const data =
    response.status === 204 || response.status === 202
      ? undefined
      : await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error ?? `Request failed (${response.status})`);
  }
  return data as T;
}
function text(tag: string, value: string, className = ""): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}
function button(
  label: string,
  handler: () => Promise<unknown>,
  className = "secondary",
): HTMLButtonElement {
  const node = document.createElement("button");
  node.textContent = label;
  node.type = "button";
  node.className = className;
  node.onclick = async () => {
    node.disabled = true;
    try {
      await handler();
      await refresh(true);
    } catch (error) {
      notice((error as Error).message);
    } finally {
      node.disabled = false;
    }
  };
  return node;
}
function renderActions(actions: Action[]) {
  el("actions").replaceChildren();
  if (!actions.length)
    el("actions").append(text("p", "Proposed actions will appear here.", "muted"));
  for (const action of actions) {
    const card = text("article", "", "action");
    card.append(
      text("h3", action.proposal.title),
      text("span", `${action.proposal.kind} · ${action.status}`, "pill"),
    );
    const details = document.createElement("details");
    details.append(
      text("summary", "Review exact proposed change"),
      text("pre", JSON.stringify(action.proposal, null, 2)),
    );
    card.append(details);
    if (action.status === "pending") {
      const row = text("div", "", "row");
      row.append(
        button("Approve this change", () => api(`/api/actions/${action.id}/approve`, {}), ""),
        button("Reject", () => api(`/api/actions/${action.id}/reject`, {}), "danger"),
      );
      card.append(row);
    }
    if (action.result) card.append(text("pre", action.result));
    el("actions").append(card);
  }
}

async function refreshDocuments() {
  const documents = await api<DocumentInfo[]>("/api/documents");
  const serialized = JSON.stringify({ documents, selected });
  const meetingId = selected;
  if (serialized === lastDocuments) return;
  lastDocuments = serialized;
  const list = el("documents");
  list.replaceChildren();
  if (!documents.length) list.append(text("p", "No documents uploaded yet.", "muted"));
  for (const documentInfo of documents) {
    const card = text("article", "", "action");
    card.append(
      text("h3", documentInfo.filename),
      text(
        "p",
        `${documentInfo.characters.toLocaleString()} characters · ${documentInfo.chunks} sections`,
        "muted",
      ),
    );
    for (const warning of documentInfo.warnings) card.append(text("p", warning, "muted"));
    if (documentInfo.processing === "plain-text")
      card.append(
        text(
          "p",
          "Read as plain text. No antivirus scan; Markdown and links are not executed or fetched.",
          "muted",
        ),
      );
    if (documentInfo.processing === "local")
      card.append(
        text(
          "p",
          "Read locally without malware scanning. Only share documents you trust.",
          "muted",
        ),
      );
    if (documentInfo.processing === "scanned")
      card.append(text("p", "Previously malware-scanned.", "muted"));
    if (documentInfo.protectionVersion !== 1) {
      card.append(
        text(
          "p",
          "Re-upload required: this file predates the current safety checks. It is unavailable to the agent.",
          "muted",
        ),
      );
    } else if (!documentInfo.reviewedAt) {
      card.append(
        text(
          "p",
          "Not available to the agent yet. Use the review button below to read and share it.",
          "muted",
        ),
      );
    } else {
      card.append(
        text(
          "p",
          meetingId
            ? documentInfo.sharedMeetingIds.includes(meetingId)
              ? "Available to the agent in the selected meeting."
              : "Not available to the selected meeting. Choose Share with selected meeting below."
            : "Reviewed. Select a meeting, then share this document with it.",
          "muted",
        ),
      );
    }
    card.append(
      button(
        documentInfo.reviewedAt
          ? "Read document"
          : meetingId
            ? "Review and share"
            : "Review document",
        () => openDocumentReview(documentInfo, meetingId),
        "",
      ),
      button(
        "Remove document",
        async () => {
          if (
            !window.confirm(
              `Remove ${documentInfo.filename} from future retrieval? Earlier answers and meeting history are kept.`,
            )
          )
            return;
          await api(`/api/documents/${documentInfo.id}`, undefined, { method: "DELETE" });
        },
        "danger",
      ),
    );
    if (documentInfo.reviewedAt && meetingId) {
      const shared = documentInfo.sharedMeetingIds.includes(meetingId);
      card.append(
        button(
          shared ? "Stop sharing with selected meeting" : "Share with selected meeting",
          async () => {
            if (
              shared &&
              !window.confirm(
                "Stop future retrieval? Existing answers, Eve context, and shared meeting history may still contain this document.",
              )
            )
              return;
            await api(`/api/documents/${documentInfo.id}/access`, { meetingId, enabled: !shared });
          },
        ),
      );
    }
    list.append(card);
  }
}
async function openDocumentReview(documentInfo: DocumentInfo, meetingId: string | null) {
  const dialog = document.createElement("dialog");
  dialog.className = "documentReview";
  const heading = text("h2", documentInfo.filename);
  heading.id = `review-${documentInfo.id}`;
  dialog.setAttribute("aria-labelledby", heading.id);
  const status = text("p", "Loading the full extracted text…", "muted");
  const content = text("pre", "");
  const close = document.createElement("button");
  close.textContent = "Close";
  close.className = "secondary";
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.append(heading, status, content);
  if (meetingId)
    dialog.append(text("p", el("documentScope").textContent ?? "Selected meeting", "muted"));
  for (const warning of documentInfo.warnings) dialog.append(text("p", warning));
  const actions = text("div", "", "row");
  actions.append(close);
  let approve: HTMLButtonElement | undefined;
  if (documentInfo.protectionVersion === 1 && !documentInfo.reviewedAt) {
    dialog.append(
      text(
        "p",
        meetingId
          ? "Review the text and check for sensitive information. Confirm below to make it available to the selected meeting."
          : "Review the text and check for sensitive information. You can share it after selecting a meeting.",
      ),
    );
    approve = document.createElement("button");
    approve.textContent = meetingId
      ? "Mark reviewed and share with this meeting"
      : "Mark as reviewed";
    approve.disabled = true;
    approve.onclick = async () => {
      approve!.disabled = true;
      try {
        await api(`/api/documents/${documentInfo.id}/review`, {
          meetingId: meetingId || undefined,
        });
        dialog.close();
        await refresh(true);
        notice(
          meetingId
            ? "Document reviewed and shared. You can ask the agent about it now."
            : "Document reviewed. Select a meeting to share it.",
        );
      } catch (error) {
        status.textContent = (error as Error).message;
        approve!.disabled = false;
      }
    };
    actions.prepend(approve);
  }
  dialog.append(actions);
  document.body.append(dialog);
  dialog.showModal();
  try {
    let next: number | null = 0;
    const sections: string[] = [];
    while (next !== null) {
      const page: DocumentPage = await api(`/api/documents/${documentInfo.id}?startChunk=${next}`);
      if (!dialog.isConnected) return;
      for (const chunk of page.chunks)
        sections.push(`${chunk.location} · section ${chunk.index + 1}\n${chunk.text}`);
      if (page.nextChunk !== null && (page.nextChunk <= next || page.nextChunk > 1000))
        throw new Error("Document paging failed. Close and reopen the review.");
      next = page.nextChunk;
    }
    content.textContent = sections.join("\n\n");
    status.textContent =
      "Full extracted text. Scroll to review; no section-by-section clicks are needed.";
    if (approve) approve.disabled = false;
  } catch (error) {
    status.textContent = `Could not load the full document: ${(error as Error).message}`;
  }
}
async function showMeeting(id: string) {
  selected = id;
  const data = await api<{
    meeting: Meeting;
    transcript: TranscriptEntry[];
    previewUrl: string;
    artifacts: { url: string; visual: { title: string } }[];
  }>(`/api/meetings/${id}`);
  if (selected !== id) return;
  const { meeting } = data;
  el("documentScope").textContent = `Sharing controls below apply to: ${meeting.title}`;
  await refreshDocuments();
  const detail = el("detail");
  detail.replaceChildren(text("h2", meeting.title), text("span", meeting.status, "pill"));
  const row = text("div", "", "row");
  const preview = document.createElement("a");
  preview.href = data.previewUrl + "&preview=1";
  preview.target = "_blank";
  preview.rel = "noopener noreferrer";
  preview.textContent = "Open camera preview";
  row.append(preview);
  if (!meeting.endedAt)
    row.append(
      button("End & summarize", () => api(`/api/meetings/${id}/end`, {})),
      button("Stop screen share", () => api(`/api/meetings/${id}/stop-share`, {})),
    );
  detail.append(row);
  for (const artifact of data.artifacts) {
    const link = document.createElement("a");
    link.href = artifact.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = `Shared visual: ${artifact.visual.title}`;
    detail.append(link);
  }
  if (meeting.summary) {
    detail.append(text("p", meeting.summary.summary));
    for (const [title, values] of [
      ["Decisions", meeting.summary.decisions],
      ["Open questions", meeting.summary.openQuestions],
    ] as const) {
      if (values.length) {
        detail.append(text("h3", title));
        const list = document.createElement("ul");
        values.forEach((value) => list.append(text("li", value)));
        detail.append(list);
      }
    }
  }
  if (!meeting.endedAt) {
    const form = document.createElement("form");
    const label = text("label", "Ask the meeting agent");
    label.setAttribute("for", "question");
    const input = document.createElement("textarea");
    input.id = "question";
    input.required = true;
    input.maxLength = 12000;
    input.placeholder = "Agent, show a chart of onboarding issues and analyze the trend.";
    const send = document.createElement("button");
    send.textContent = "Ask in chat";
    form.append(label, input, send);
    form.onsubmit = async (event) => {
      event.preventDefault();
      send.disabled = true;
      notice("Checking context…");
      try {
        await api(`/api/meetings/${id}/ask`, { question: input.value, response_mode: "chat" });
        notice("");
        await showMeeting(id);
        await refresh(true);
      } catch (error) {
        notice((error as Error).message);
      } finally {
        send.disabled = false;
      }
    };
    detail.append(form);
  }
  const transcript = document.createElement("details");
  transcript.append(text("summary", `Transcript · ${data.transcript.length} entries`));
  for (const entry of data.transcript)
    transcript.append(text("div", `${entry.speaker} · ${entry.source}\n${entry.text}`, "entry"));
  detail.append(transcript);
}
async function refresh(force = false) {
  if (polling) return;
  polling = true;
  try {
    const data = await api<{
      voiceProvider: "assemblyai" | "gpt-live";
      companyId: string;
      meetings: Meeting[];
      actions: Action[];
      jobs: unknown[];
    }>("/api/state");
    el("mode").textContent = data.voiceProvider === "gpt-live" ? "GPT-Live-1" : "AssemblyAI";
    el("company").textContent = data.companyId.toUpperCase();
    await refreshDocuments();
    const serialized = JSON.stringify(data);
    if (serialized !== lastState || force) {
      lastState = serialized;
      el("meetings").replaceChildren();
      for (const meeting of data.meetings)
        el("meetings").append(
          button(
            `${meeting.title} · ${meeting.status}`,
            () => showMeeting(meeting.id),
            `meeting${selected === meeting.id ? " selected" : ""}`,
          ),
        );
      renderActions(data.actions);
      el("jobsPanel").hidden = !data.jobs.length;
      el("jobs").replaceChildren(text("pre", JSON.stringify(data.jobs, null, 2)));
      // Preserve a draft question while the operator types.
      if (
        selected &&
        !el<HTMLTextAreaElement>("question")?.value &&
        document.activeElement?.tagName !== "TEXTAREA"
      )
        await showMeeting(selected);
    }
  } finally {
    polling = false;
  }
}
el<HTMLFormElement>("documentForm").onsubmit = async (event) => {
  event.preventDefault();
  const file = el<HTMLInputElement>("documentFile").files?.[0];
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) {
    notice("Document uploads are limited to 10 MB.");
    return;
  }
  const submit = el("documentForm").querySelector<HTMLButtonElement>("button")!;
  submit.disabled = true;
  notice(`Reading ${file.name} locally… No antivirus scan is performed.`);
  try {
    const document = await api<DocumentInfo>("/api/documents", undefined, { file });
    el<HTMLFormElement>("documentForm").reset();
    await refreshDocuments();
    notice(
      `${document.filename} is saved for your review. Choose Review and share to read the text and make it available to the selected meeting.${document.warnings.length ? " Review the extraction warnings below the filename." : ""}`,
    );
  } catch (error) {
    notice((error as Error).message);
  } finally {
    submit.disabled = false;
  }
};
el<HTMLFormElement>("meetingForm").onsubmit = async (event) => {
  event.preventDefault();
  const submit = el("meetingForm").querySelector<HTMLButtonElement>("button")!;
  submit.disabled = true;
  try {
    const data = await api<{ meeting: Meeting }>("/api/meetings", {
      title: el<HTMLInputElement>("title").value,
      meetingUrl: el<HTMLInputElement>("meetingUrl").value || undefined,
    });
    await showMeeting(data.meeting.id);
    await refresh(true);
    notice("");
  } catch (error) {
    notice((error as Error).message);
  } finally {
    submit.disabled = false;
  }
};
void refresh(true).catch((error) => notice(error.message));
window.setInterval(() => {
  void refresh().catch((error) => notice(error.message));
}, 2500);
