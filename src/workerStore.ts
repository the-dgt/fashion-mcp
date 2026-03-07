import type { SessionState } from "./types.js";

const SESSION_STORAGE_KEY = "session";

export type WorkerSessionEnv = {
  FASHION_SESSIONS: DurableObjectNamespace;
};

export function createEmptySession(input: {
  goal: string;
  brandName?: string;
  notes?: string;
}): SessionState {
  const now = new Date().toISOString();
  return {
    sessionId: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    goal: input.goal,
    brandName: input.brandName,
    notes: input.notes,
    step: "collect_reference_images",
    references: [],
    shotConcepts: [],
    approvedShotIds: [],
    generations: []
  };
}

async function getStub(env: WorkerSessionEnv, sessionId: string): Promise<DurableObjectStub> {
  const id = env.FASHION_SESSIONS.idFromName(sessionId);
  return env.FASHION_SESSIONS.get(id);
}

export async function saveSession(env: WorkerSessionEnv, session: SessionState): Promise<void> {
  session.updatedAt = new Date().toISOString();
  const stub = await getStub(env, session.sessionId);
  const response = await stub.fetch("https://fashion-session/session", {
    method: "PUT",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify(session)
  });

  if (!response.ok) {
    throw new Error(`Unable to save session ${session.sessionId}: ${await response.text()}`);
  }
}

export async function loadSession(env: WorkerSessionEnv, sessionId: string): Promise<SessionState> {
  const stub = await getStub(env, sessionId);
  const response = await stub.fetch("https://fashion-session/session", {
    method: "GET"
  });

  if (response.status === 404) {
    throw new Error(`ENOENT: session '${sessionId}' not found`);
  }

  if (!response.ok) {
    throw new Error(`Unable to load session ${sessionId}: ${await response.text()}`);
  }

  return (await response.json()) as SessionState;
}

export class FashionSessionDurableObject {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: WorkerSessionEnv
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname !== "/session") {
      return new Response("Not found", { status: 404 });
    }

    if (request.method === "GET") {
      const session = await this.ctx.storage.get<SessionState>(SESSION_STORAGE_KEY);
      if (!session) {
        return new Response("Session not found", { status: 404 });
      }

      return Response.json(session);
    }

    if (request.method === "PUT") {
      const session = (await request.json()) as SessionState;
      await this.ctx.storage.put(SESSION_STORAGE_KEY, session);
      return new Response("ok");
    }

    return new Response("Method not allowed", {
      status: 405
    });
  }
}
