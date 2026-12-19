import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import { Note } from "@/lib/types";
import { draftOwner, findRestorableDraft, setDraftOwner } from "@/lib/drafts";
import { resetConnection } from "@/lib/connection";
import { FetchCall, jsonResponse, mockFetch } from "@/test/fetch-mock";
import { NoteEditor } from "./NoteEditor";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const NOTE_ID = "0123456789abcdef0123456789abcdef";
const RESOURCE_ID = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";

const newNote: Note = {
  id: NOTE_ID,
  title: "",
  body: "",
  updatedTime: 1000,
  createdTime: 1000,
  parentId: "f".repeat(32),
  notebookId: "f".repeat(32),
  notebookTitle: "Work",
  tags: [],
  isTodo: false,
  todoCompleted: false,
  markupLanguage: 1,
};

function mockServer(note: Note) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let version = note.updatedTime;
  const calls = mockFetch(async (call: FetchCall) => {
    if (call.method === "POST" && call.path === "/api/resources") {
      await gate;
      return jsonResponse({ id: RESOURCE_ID, title: "report.pdf", mime: "application/pdf", size: 8 }, 201);
    }
    if (call.method === "PUT" && call.path === `/api/notes/${NOTE_ID}`) {
      version += 1000;
      return jsonResponse({ ...note, ...(call.body as object), updatedTime: version });
    }
    return undefined;
  });
  return { calls, release };
}

function renderEditor(note: Note) {
  const onDone = vi.fn();
  const result = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <NoteEditor note={note} focusTitle onDone={onDone} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { onDone, unmount: result.unmount };
}

function attachPdf() {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })] } });
}

beforeAll(() => {
  const empty = { length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] } as unknown as DOMRectList;
  Range.prototype.getClientRects = () => empty;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetConnection();
  setDraftOwner(draftOwner("me@example.com", "notes.example.com"));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NoteEditor in-flight uploads across mode switches and note changes", () => {
  it("replaces the placeholder when switching to Preview before the upload finishes", async () => {
    localStorage.setItem("joplin-editor-mode", "edit");
    const { calls, release } = mockServer(newNote);
    renderEditor(newNote);

    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", true);

    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));

    expect((calls.find((c) => c.method === "PUT")!.body as { body: string }).body).toBe(`[report.pdf](:/${RESOURCE_ID})`);
  });

  it("saves an in-flight upload onto the previous note after unmounting (switching or creating another note)", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const { calls, release } = mockServer(newNote);
    const { unmount } = renderEditor(newNote);

    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));

    unmount();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    release();
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.path === `/api/notes/${NOTE_ID}`)).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({
      title: "",
      body: `[report.pdf](:/${RESOURCE_ID})`,
      baseUpdatedTime: 1000,
    });
    expect(findRestorableDraft(newNote)).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Attached file to "Untitled"');
  });

  it("chains an in-flight upload after the unmount title flush without a 409 conflict", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const { calls, release } = mockServer(newNote);
    const { unmount } = renderEditor(newNote);

    fireEvent.change(screen.getByLabelText("Note title"), { target: { value: "Statement" } });
    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));

    unmount();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));

    release();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));

    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts[0].body).toEqual({ title: "Statement", body: "", baseUpdatedTime: 1000 });
    expect(puts[1].body).toEqual({
      title: "Statement",
      body: `[report.pdf](:/${RESOURCE_ID})`,
      baseUpdatedTime: 2000,
    });
    expect(toast.success).toHaveBeenCalledWith('Attached file to "Statement"');
  });

  it("saves both attachments when two uploads finish after unmount", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    const res1 = "1".repeat(32);
    const res2 = "2".repeat(32);
    let release1!: () => void;
    let release2!: () => void;
    const gate1 = new Promise<void>((r) => (release1 = r));
    const gate2 = new Promise<void>((r) => (release2 = r));
    let uploadNum = 0;
    let version = 1000;

    const calls = mockFetch(async (call) => {
      if (call.method === "POST" && call.path === "/api/resources") {
        const idx = ++uploadNum;
        if (idx === 1) {
          await gate1;
          return jsonResponse({ id: res1, title: "one.pdf", mime: "application/pdf", size: 8 }, 201);
        }
        await gate2;
        return jsonResponse({ id: res2, title: "two.pdf", mime: "application/pdf", size: 8 }, 201);
      }
      if (call.method === "PUT" && call.path === `/api/notes/${NOTE_ID}`) {
        version += 1000;
        return jsonResponse({ ...newNote, ...(call.body as object), updatedTime: version });
      }
      return undefined;
    });

    const { unmount } = renderEditor(newNote);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["%PDF-1.4"], "one.pdf", { type: "application/pdf" }),
          new File(["%PDF-1.4"], "two.pdf", { type: "application/pdf" }),
        ],
      },
    });
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading two.pdf…"));

    unmount();
    release1();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));
    expect((calls.filter((c) => c.method === "PUT")[0].body as { body: string }).body.trim()).toBe(`[one.pdf](:/${res1})`);

    release2();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect((calls.filter((c) => c.method === "PUT")[1].body as { body: string }).body.trim()).toBe(
      `[one.pdf](:/${res1})\n[two.pdf](:/${res2})`
    );
  });

  it("clears the stored draft and does not save when an upload fails after unmount", async () => {
    localStorage.setItem("joplin-editor-mode", "split");
    let fail!: () => void;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    const calls = mockFetch(async (call) => {
      if (call.path === "/api/resources") {
        await gate;
        return jsonResponse({ error: "Server error" }, 500);
      }
      return undefined;
    });

    const { unmount } = renderEditor(newNote);
    attachPdf();
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("Uploading report.pdf…"));

    unmount();
    fail();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(findRestorableDraft(newNote)).toBeNull();
  });
});
