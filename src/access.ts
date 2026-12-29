import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.ts";

export const OWNER_ID = 7311727652;

export class AccessControl extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/check") {
      const userId = Number(url.searchParams.get("userId"));
      if (!Number.isSafeInteger(userId) || userId <= 0) return Response.json({ allowed: false }, { status: 400 });
      if (userId === OWNER_ID) return Response.json({ allowed: true, owner: true });
      const users = await this.ctx.storage.get<number[]>("allowedUsers") ?? [];
      return Response.json({ allowed: users.includes(userId), owner: false });
    }

    if (request.method === "GET" && url.pathname === "/config") {
      const config = await this.ctx.storage.get<Record<string, unknown>>("config") ?? {};
      return Response.json({ config });
    }

    if (request.method === "POST" && url.pathname === "/config") {
      const body = await request.json() as { actorId?: number; patch?: Record<string, unknown> };
      if (body.actorId !== OWNER_ID) return new Response("Forbidden", { status: 403 });
      if (!body.patch || typeof body.patch !== "object" || Array.isArray(body.patch)) {
        return Response.json({ ok: false, error: "Invalid config" }, { status: 400 });
      }
      const current = await this.ctx.storage.get<Record<string, unknown>>("config") ?? {};
      const next = { ...current, ...body.patch };
      await this.ctx.storage.put("config", next);
      return Response.json({ ok: true, config: next });
    }

    if (request.method === "GET" && url.pathname === "/users") {
      const users = await this.ctx.storage.get<number[]>("allowedUsers") ?? [];
      return Response.json({ users: [...users].sort((a, b) => a - b) });
    }

    if (request.method === "POST" && (url.pathname === "/allow" || url.pathname === "/deny")) {
      const body = await request.json() as { actorId?: number; userId?: number };
      if (body.actorId !== OWNER_ID) return new Response("Forbidden", { status: 403 });
      const targetId = body.userId;
      if (typeof targetId !== "number" || !Number.isSafeInteger(targetId) || targetId <= 0) {
        return Response.json({ ok: false, error: "Invalid user ID" }, { status: 400 });
      }
      if (targetId === OWNER_ID) return Response.json({ ok: false, error: "Owner access is permanent" }, { status: 400 });
      const users = new Set(await this.ctx.storage.get<number[]>("allowedUsers") ?? []);
      if (url.pathname === "/allow") users.add(targetId);
      else users.delete(targetId);
      await this.ctx.storage.put("allowedUsers", [...users]);
      return Response.json({ ok: true, users: [...users] });
    }

    return new Response("Not found", { status: 404 });
  }
}
